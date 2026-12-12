import { BASE_URL, USERS } from "../../config.ts";
import { api, expect, k8s, plugins, test } from "../lib/index.ts";

const { bind, unbind, waitForNamespace, allowed } = k8s.rbac;
const alice = USERS.alice.subject;
const bob = USERS.bob.subject;

const eventuallyStatus = (fn: () => Promise<number>, want: number) =>
  expect
    .poll(fn, { timeout: 20_000, intervals: [500, 1_000, 2_000] })
    .toBe(want);

test.describe("plugins: admin access UI single-action grants & user preferences", () => {
  test("admin grants a single plugin action via /admin/access UI and K8s RBAC propagates it", async ({
    page,
    request,
    slug,
  }) => {
    await api.createProject(request, slug);
    await api.createEnvironment(request, { project: slug, name: "staging" });
    for (const ns of [slug, `${slug}-production`, `${slug}-staging`]) {
      await waitForNamespace(ns);
    }

    await page.goto("/admin/access");
    await expect(page.getByTestId("admin-access-page")).toBeVisible();
    await page.getByTestId("admin-access-project-picker").selectOption(slug);
    await expect(page.getByTestId("project-access-panel")).toBeVisible();

    await page.getByTestId("project-access-add").click();
    await page.getByTestId("binding-grant-action").click();
    await page.getByTestId("binding-plugin-input").fill("echo");
    await page.getByTestId("binding-action-input").fill("reload");
    await page.getByTestId("binding-subject-name-0").fill(alice);
    await page.getByTestId("binding-submit").click();

    // Operator propagates the action-grant Role and RoleBinding into every env namespace.
    for (const ns of [`${slug}-production`, `${slug}-staging`]) {
      await expect
        .poll(
          async () =>
            allowed({
              user: alice,
              verb: "execute",
              group: "moonrake.io",
              resource: "instances",
              subresource: "plugin.echo.reload",
              namespace: ns,
            }),
          { timeout: 30_000, intervals: [500, 1_000, 2_000] },
        )
        .toBe(true);

      expect(
        await allowed({
          user: alice,
          verb: "execute",
          group: "moonrake.io",
          resource: "instances",
          subresource: "plugin.echo.ping",
          namespace: ns,
        }),
      ).toBe(false);
    }

    const grantRoles = await k8s.plugins.listActionGrantRoles(
      `${slug}-production`,
    );
    expect(grantRoles.length).toBeGreaterThan(0);
  });

  test("per-user hide preferences in localStorage are isolated per user", async ({
    as,
  }) => {
    const { page: alicePage } = await as("alice");
    const { page: bobPage } = await as("bob");

    await alicePage.goto("/");
    await bobPage.goto("/");

    const aliceKey = `moonrake.prefs.${alice}`;
    const bobKey = `moonrake.prefs.${bob}`;

    await alicePage.evaluate(
      ({ key }) => {
        window.localStorage.setItem(
          key,
          JSON.stringify({
            hiddenPanels: ["echo/console"],
            hiddenComponentTypes: ["echo/echo"],
          }),
        );
      },
      { key: aliceKey },
    );

    const bobRaw = await bobPage.evaluate(
      ({ key }) => window.localStorage.getItem(key),
      { key: bobKey },
    );
    expect(bobRaw).toBeNull();
  });
});

test.describe("plugins: actions across all 4 roles, single-action grants & Customize UI", () => {
  test.skip(
    !plugins.hasPluginRegistry(),
    "Set E2E_PLUGIN_REGISTRY (e.g. registry.moonrake-e2e.svc.cluster.local:5000) to run plugin RBAC and action specs.",
  );

  test("unary & streaming echo actions enforce RBAC across viewer, deployer, editor, admin, single-action grants, and panel UI", async ({
    request,
    slug,
    as,
  }) => {
    const { echoV1: echoRef } = plugins.resolveFixtureRefs();
    if (!echoRef) {
      test.skip(true, "Missing echo fixture OCI ref");
      return;
    }

    await api.plugins.ensureInstalled(request, {
      name: "echo",
      ref: echoRef,
    });
    await k8s.plugins.waitForPluginPhase({ name: "echo", phase: "Ready" });

    await api.createProject(request, slug);
    await waitForNamespace(`${slug}-production`);

    await api.createPluginComponent(request, {
      project: slug,
      name: "echo-a",
      plugin: "echo",
      componentType: "echo",
      settings: { greeting: "rbac-hello" },
    });

    await expect
      .poll(
        async () => {
          const res = await request.get(
            `/api/projects/${encodeURIComponent(slug)}/environments/production/instances/echo-a`,
          );
          if (!res.ok()) {
            return "";
          }
          const inst: unknown = await res.json();
          const status =
            typeof inst === "object" &&
            inst !== null &&
            "status" in inst &&
            typeof inst.status === "object" &&
            inst.status !== null
              ? inst.status
              : {};
          return "phase" in status ? String(status.phase) : "";
        },
        { timeout: 90_000, intervals: [1_000, 2_000] },
      )
      .toBe("Running");

    const { page: alicePage, request: aliceReq } = await as("alice");
    const { page: bobPage, request: bobReq } = await as("bob");
    const aliceCliToken = await api.mintCliToken(aliceReq);
    const aliceCli = plugins.createCliWorkspace({
      serverUrl: BASE_URL,
      auth: aliceCliToken,
      context: { project: slug, environment: "production" },
    });

    try {
      await test.step("moonrake-viewer: info query & streaming events succeed; reload & ping return 403", async () => {
        await bind(slug, "alice-role", "moonrake-viewer", { user: alice });

        await eventuallyStatus(async () => {
          const res = await api.actions.invoke(aliceReq, {
            project: slug,
            env: "production",
            component: "echo-a",
            plugin: "echo",
            action: "info",
          });
          return res.status;
        }, 200);

        const reloadRes = await api.actions.invoke(aliceReq, {
          project: slug,
          env: "production",
          component: "echo-a",
          plugin: "echo",
          action: "reload",
        });
        expect(reloadRes.status).toBe(403);

        const pingRes = await api.actions.invoke(aliceReq, {
          project: slug,
          env: "production",
          component: "echo-a",
          plugin: "echo",
          action: "ping",
          payload: { note: "denied-for-viewer" },
        });
        expect(pingRes.status).toBe(403);

        // CLI honors the exact same RBAC rules.
        const cliInfo = await plugins.runCli({
          workspace: aliceCli,
          args: ["action", "echo-a", "echo/info", "--json"],
        });
        expect(cliInfo.exitCode, cliInfo.stderr).toBe(0);
        expect(cliInfo.stdout).toContain("rbac-hello");

        const cliPingDenied = await plugins.runCli({
          workspace: aliceCli,
          args: [
            "action",
            "echo-a",
            "echo/ping",
            "--input",
            JSON.stringify({ note: "denied" }),
          ],
        });
        expect(cliPingDenied.exitCode).not.toBe(0);

        // Viewer can stream echo/events and receives all 3 SSE events.
        const streamResult = await api.actions.stream({
          request: aliceReq,
          project: slug,
          env: "production",
          component: "echo-a",
          plugin: "echo",
          action: "events",
          payload: { prefix: "rbac" },
          maxEvents: 3,
          timeoutMs: 20_000,
        });
        expect(streamResult.status).toBe(200);
        expect(streamResult.events.length).toBe(3);
        expect(JSON.stringify(streamResult.events[0]?.data)).toContain(
          "rbac-1",
        );
        expect(JSON.stringify(streamResult.events[2]?.data)).toContain(
          "rbac-3",
        );

        await unbind(slug, "alice-role");
      });

      await test.step("moonrake-deployer: info & reload succeed; ping returns 403", async () => {
        await bind(slug, "alice-role", "moonrake-deployer", { user: alice });

        await eventuallyStatus(async () => {
          const res = await api.actions.invoke(aliceReq, {
            project: slug,
            env: "production",
            component: "echo-a",
            plugin: "echo",
            action: "reload",
          });
          return res.status;
        }, 200);

        const pingRes = await api.actions.invoke(aliceReq, {
          project: slug,
          env: "production",
          component: "echo-a",
          plugin: "echo",
          action: "ping",
          payload: { note: "denied-for-deployer" },
        });
        expect(pingRes.status).toBe(403);

        await unbind(slug, "alice-role");
      });

      await test.step("moonrake-editor & moonrake-admin: ping succeeds", async () => {
        await bind(slug, "alice-role", "moonrake-editor", { user: alice });
        await eventuallyStatus(async () => {
          const res = await api.actions.invoke(aliceReq, {
            project: slug,
            env: "production",
            component: "echo-a",
            plugin: "echo",
            action: "ping",
            payload: { note: "editor-ok" },
          });
          return res.status;
        }, 200);
        await unbind(slug, "alice-role");

        // Admin executes directly too.
        const adminPing = await api.actions.invoke(request, {
          project: slug,
          env: "production",
          component: "echo-a",
          plugin: "echo",
          action: "ping",
          payload: { note: "admin-ok" },
        });
        expect(adminPing.status).toBe(200);
      });

      await test.step("single-action grant gives viewer bob echo/reload without editor privileges", async () => {
        await bind(slug, "bob-viewer", "moonrake-viewer", { user: bob });
        const grantRes = await api.access.createProject(request, {
          project: slug,
          action: { plugin: "echo", action: "reload" },
          subjects: [{ kind: "User", name: bob }],
        });
        expect(grantRes.status(), await grantRes.text()).toBe(201);

        await eventuallyStatus(async () => {
          const res = await api.actions.invoke(bobReq, {
            project: slug,
            env: "production",
            component: "echo-a",
            plugin: "echo",
            action: "reload",
          });
          return res.status;
        }, 200);

        const deniedPing = await api.actions.invoke(bobReq, {
          project: slug,
          env: "production",
          component: "echo-a",
          plugin: "echo",
          action: "ping",
          payload: { note: "still-denied" },
        });
        expect(deniedPing.status).toBe(403);
      });

      await test.step("entry.js panel renders query + stream + visible() and Customize popover hides per user", async () => {
        await bind(slug, "alice-viewer", "moonrake-viewer", { user: alice });

        await alicePage.goto(
          `/projects/${slug}/environments/production/components`,
        );
        await alicePage
          .locator('[data-testid="component.node"][data-name="echo-a"]')
          .click();
        await expect(alicePage.getByTestId("component.drawer")).toBeVisible();

        const consoleTab = alicePage.getByTestId(
          "component.drawer.tab.plugin:echo:console",
        );
        await expect(consoleTab).toBeVisible();
        await consoleTab.click();

        // Panel renders info query output and hides editor-only Send Ping button for viewer.
        await expect(alicePage.getByTestId("echo-info-output")).toContainText(
          "rbac-hello",
          { timeout: 20_000 },
        );
        await expect(
          alicePage.getByRole("button", { name: "Send Ping" }),
        ).toHaveCount(0);

        // Stream Events button streams 3 SSE events in the panel UI.
        await alicePage.getByRole("button", { name: "Stream Events" }).click();
        await expect(
          alicePage.getByTestId("echo-events-list").locator("li"),
        ).toHaveCount(3, { timeout: 20_000 });

        // Hide Echo Console via Customize popover.
        await alicePage
          .getByTestId("component-drawer-panels-customize")
          .click();
        await alicePage
          .getByRole("menuitemcheckbox", { name: /Echo Console/i })
          .click();
        await expect(consoleTab).toHaveCount(0);

        // API query still succeeds (hiding in UI is strictly separate from RBAC).
        const stillAllowed = await api.actions.invoke(aliceReq, {
          project: slug,
          env: "production",
          component: "echo-a",
          plugin: "echo",
          action: "info",
        });
        expect(stillAllowed.status).toBe(200);

        // Bob still sees the Echo Console tab unaffected by alice's localStorage preferences.
        await bobPage.goto(
          `/projects/${slug}/environments/production/components`,
        );
        await bobPage
          .locator('[data-testid="component.node"][data-name="echo-a"]')
          .click();
        await expect(
          bobPage.getByTestId("component.drawer.tab.plugin:echo:console"),
        ).toBeVisible();

        // Reset hidden panels restores Echo Console for alice.
        await alicePage
          .getByTestId("component-drawer-panels-customize-reset")
          .click();
        await expect(consoleTab).toBeVisible();
      });
    } finally {
      aliceCli.cleanup();
    }
  });
});
