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
    await page.getByTestId("binding-plugin-input").fill("postgres");
    await page.getByTestId("binding-action-input").fill("backup");
    await page.getByTestId("binding-subject-name-0").fill(alice);
    await page.getByTestId("binding-submit").click();

    // Operator propagates the action-grant Role and RoleBinding into every env namespace.
    for (const ns of [`${slug}-production`, `${slug}-staging`]) {
      await expect
        .poll(
          async () =>
            allowed({
              user: alice,
              verb: "create",
              group: "moonrake.io",
              resource: "instances",
              subresource: "plugin.postgres.backup",
              namespace: ns,
            }),
          { timeout: 30_000, intervals: [500, 1_000, 2_000] },
        )
        .toBe(true);

      expect(
        await allowed({
          user: alice,
          verb: "create",
          group: "moonrake.io",
          resource: "instances",
          subresource: "plugin.postgres.execute",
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
            hiddenPanels: ["postgres/sql-console"],
            hiddenComponentTypes: ["postgres/postgres"],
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
    "Set E2E_PLUGIN_REGISTRY (e.g. ghcr.io/moonrake) to run plugin RBAC and action specs.",
  );

  test("unary postgres & streaming nats actions enforce RBAC across viewer, deployer, editor, admin, and single-action grants", async ({
    request,
    slug,
    as,
  }) => {
    const postgresRef = plugins.resolvePluginRef({ name: "postgres" });
    const natsRef = plugins.resolvePluginRef({ name: "nats" });
    if (!postgresRef || !natsRef) {
      test.skip(true, "Missing postgres or nats OCI ref");
      return;
    }

    await api.plugins.ensureInstalled(request, {
      name: "postgres",
      ref: postgresRef,
    });
    await api.plugins.ensureInstalled(request, {
      name: "nats",
      ref: natsRef,
    });
    await k8s.plugins.waitForPluginPhase({ name: "postgres", phase: "Ready" });
    await k8s.plugins.waitForPluginPhase({ name: "nats", phase: "Ready" });

    await api.createProject(request, slug);
    await waitForNamespace(`${slug}-production`);

    await api.createPluginComponent(request, {
      project: slug,
      name: "pg",
      plugin: "postgres",
      componentType: "postgres",
      settings: { database: "app", storageSize: "1Gi" },
    });
    await api.createPluginComponent(request, {
      project: slug,
      name: "mq",
      plugin: "nats",
      componentType: "nats",
      settings: { jetstreamEnabled: true, storageSize: "1Gi" },
    });

    for (const component of ["pg", "mq"]) {
      await expect
        .poll(
          async () => {
            const inst = await api.getInstance(request, {
              project: slug,
              env: "production",
              component,
            });
            const status =
              typeof inst["status"] === "object" && inst["status"] !== null
                ? inst["status"]
                : {};
            return "phase" in status ? String(status.phase) : "";
          },
          { timeout: 150_000, intervals: [2_000, 3_000] },
        )
        .toBe("Running");
    }

    const { page: alicePage, request: aliceReq } = await as("alice");
    const { page: bobPage, request: bobReq } = await as("bob");
    const aliceCliToken = await api.mintCliToken(aliceReq);
    const aliceCli = plugins.createCliWorkspace({
      serverUrl: BASE_URL,
      auth: aliceCliToken,
      context: { project: slug, environment: "production" },
    });

    try {
      await test.step("moonrake-viewer: read-only query & streaming watch-subject succeed; backup & execute return 403", async () => {
        await bind(slug, "alice-role", "moonrake-viewer", { user: alice });

        await eventuallyStatus(async () => {
          const res = await api.actions.invoke(aliceReq, {
            project: slug,
            env: "production",
            component: "pg",
            plugin: "postgres",
            action: "query",
            payload: { sql: "SELECT 1 AS ok;", readOnly: true },
          });
          return res.status;
        }, 200);

        const backupRes = await api.actions.invoke(aliceReq, {
          project: slug,
          env: "production",
          component: "pg",
          plugin: "postgres",
          action: "backup",
          payload: { format: "plain" },
        });
        expect(backupRes.status).toBe(403);

        const execRes = await api.actions.invoke(aliceReq, {
          project: slug,
          env: "production",
          component: "pg",
          plugin: "postgres",
          action: "execute",
          payload: { sql: "CREATE TABLE IF NOT EXISTS t1 (id int);" },
        });
        expect(execRes.status).toBe(403);

        // CLI honors the exact same RBAC rules.
        const cliQuery = await plugins.runCli({
          workspace: aliceCli,
          args: [
            "action",
            "pg",
            "postgres/query",
            "--input",
            JSON.stringify({ sql: "SELECT 1 AS ok;", readOnly: true }),
            "--json",
          ],
        });
        expect(cliQuery.exitCode, cliQuery.stderr).toBe(0);

        const cliExecDenied = await plugins.runCli({
          workspace: aliceCli,
          args: [
            "action",
            "pg",
            "postgres/execute",
            "--input",
            JSON.stringify({ sql: "CREATE TABLE IF NOT EXISTS t1 (id int);" }),
          ],
        });
        expect(cliExecDenied.exitCode).not.toBe(0);

        // Viewer can stream nats watch-subject while admin publishes a live message.
        const subject = `e2e.${slug}.events`;
        const streamPromise = api.actions.stream({
          request: aliceReq,
          project: slug,
          env: "production",
          component: "mq",
          plugin: "nats",
          action: "watch-subject",
          payload: { subject },
          maxEvents: 1,
          timeoutMs: 20_000,
        });

        await new Promise((r) => setTimeout(r, 1_500));
        const pubRes = await api.actions.invoke(request, {
          project: slug,
          env: "production",
          component: "mq",
          plugin: "nats",
          action: "publish",
          payload: { subject, payload: "hello-nats-sse" },
        });
        expect(pubRes.status).toBe(200);

        const streamResult = await streamPromise;
        expect(streamResult.status).toBe(200);
        expect(streamResult.events.length).toBeGreaterThanOrEqual(1);
        expect(JSON.stringify(streamResult.events[0]?.data)).toContain(
          "hello-nats-sse",
        );

        await unbind(slug, "alice-role");
      });

      await test.step("moonrake-deployer: query & backup succeed; execute returns 403", async () => {
        await bind(slug, "alice-role", "moonrake-deployer", { user: alice });

        await eventuallyStatus(async () => {
          const res = await api.actions.invoke(aliceReq, {
            project: slug,
            env: "production",
            component: "pg",
            plugin: "postgres",
            action: "backup",
            payload: { format: "plain", label: "deployer-test" },
          });
          return res.status;
        }, 200);

        const execRes = await api.actions.invoke(aliceReq, {
          project: slug,
          env: "production",
          component: "pg",
          plugin: "postgres",
          action: "execute",
          payload: { sql: "CREATE TABLE IF NOT EXISTS t2 (id int);" },
        });
        expect(execRes.status).toBe(403);

        await unbind(slug, "alice-role");
      });

      await test.step("moonrake-editor & moonrake-admin: execute succeeds", async () => {
        await bind(slug, "alice-role", "moonrake-editor", { user: alice });
        await eventuallyStatus(async () => {
          const res = await api.actions.invoke(aliceReq, {
            project: slug,
            env: "production",
            component: "pg",
            plugin: "postgres",
            action: "execute",
            payload: { sql: "CREATE TABLE IF NOT EXISTS e2e_items (id int);" },
          });
          return res.status;
        }, 200);
        await unbind(slug, "alice-role");

        // Admin executes directly too.
        const adminExec = await api.actions.invoke(request, {
          project: slug,
          env: "production",
          component: "pg",
          plugin: "postgres",
          action: "execute",
          payload: { sql: "INSERT INTO e2e_items (id) VALUES (42);" },
        });
        expect(adminExec.status).toBe(200);
      });

      await test.step("single-action grant gives viewer bob postgres/backup without editor privileges", async () => {
        await bind(slug, "bob-viewer", "moonrake-viewer", { user: bob });
        const grantRes = await api.access.createProject(request, {
          project: slug,
          action: { plugin: "postgres", action: "backup" },
          subjects: [{ kind: "User", name: bob }],
        });
        expect(grantRes.status(), await grantRes.text()).toBe(201);

        await eventuallyStatus(async () => {
          const res = await api.actions.invoke(bobReq, {
            project: slug,
            env: "production",
            component: "pg",
            plugin: "postgres",
            action: "backup",
            payload: { format: "plain", label: "single-grant" },
          });
          return res.status;
        }, 200);

        const deniedExec = await api.actions.invoke(bobReq, {
          project: slug,
          env: "production",
          component: "pg",
          plugin: "postgres",
          action: "execute",
          payload: { sql: "DROP TABLE IF EXISTS e2e_items;" },
        });
        expect(deniedExec.status).toBe(403);
      });

      await test.step("per-user Customize popover hides panels for alice without affecting RBAC or bob", async () => {
        await bind(slug, "alice-viewer", "moonrake-viewer", { user: alice });

        await alicePage.goto(
          `/projects/${slug}/environments/production/components`,
        );
        await alicePage
          .locator('[data-testid="component.node"][data-name="pg"]')
          .click();
        await expect(alicePage.getByTestId("component.drawer")).toBeVisible();

        const sqlTab = alicePage.getByTestId(
          "component.drawer.tab.plugin:postgres:sql-console",
        );
        await expect(sqlTab).toBeVisible();

        // Hide SQL Console via Customize popover.
        await alicePage
          .getByTestId("component-drawer-panels-customize")
          .click();
        await alicePage
          .getByRole("menuitemcheckbox", { name: /SQL Console/i })
          .click();
        await expect(sqlTab).toHaveCount(0);

        // API query still succeeds (hiding in UI is strictly separate from RBAC).
        const stillAllowed = await api.actions.invoke(aliceReq, {
          project: slug,
          env: "production",
          component: "pg",
          plugin: "postgres",
          action: "query",
          payload: { sql: "SELECT 1;", readOnly: true },
        });
        expect(stillAllowed.status).toBe(200);

        // Bob still sees the SQL Console tab unaffected by alice's localStorage preferences.
        await bobPage.goto(
          `/projects/${slug}/environments/production/components`,
        );
        await bobPage
          .locator('[data-testid="component.node"][data-name="pg"]')
          .click();
        await expect(
          bobPage.getByTestId(
            "component.drawer.tab.plugin:postgres:sql-console",
          ),
        ).toBeVisible();

        // Reset hidden panels restores SQL Console for alice.
        await alicePage
          .getByTestId("component-drawer-panels-customize-reset")
          .click();
        await expect(sqlTab).toBeVisible();
      });
    } finally {
      aliceCli.cleanup();
    }
  });
});
