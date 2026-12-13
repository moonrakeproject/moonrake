import { api, expect, k8s, plugins, test } from "../lib/index.ts";

test.describe("plugins: fault isolation", () => {
  test.skip(
    !plugins.hasPluginRegistry(),
    "Set E2E_PLUGIN_REGISTRY (e.g. registry.moonrake-e2e.svc.cluster.local:5000) to run plugin fault-isolation specs.",
  );

  test("disabling plugin isolates 503 PLUGIN_UNAVAILABLE while workload & core tabs stay healthy", async ({
    page,
    request,
    slug,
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
    await k8s.rbac.waitForNamespace(`${slug}-production`);

    await api.createPluginComponent(request, {
      project: slug,
      name: "echo-a",
      plugin: "echo",
      componentType: "echo",
      settings: { greeting: "isolation-test" },
    });

    await expect
      .poll(
        async () => {
          try {
            const inst = await k8s.plugins.getInstance(
              `${slug}-production`,
              "echo-a",
            );
            return inst.phase ?? "";
          } catch {
            return "";
          }
        },
        { timeout: 90_000, intervals: [1_000, 2_000] },
      )
      .toBe("Running");

    // Disable the echo plugin cleanly via API so PluginReconciler tears down its backend without fighting watches.
    await api.plugins.setEnabled(request, { name: "echo", enabled: false });
    await expect
      .poll(
        async () => (await k8s.plugins.listBackendDeployments("echo")).length,
        { timeout: 30_000, intervals: [1_000, 2_000] },
      )
      .toBe(0);

    try {
      // (a) API returns 503 PLUGIN_UNAVAILABLE and panel displays isolated error state.
      await expect
        .poll(
          async () => {
            const res = await api.actions.invoke(request, {
              project: slug,
              env: "production",
              component: "echo-a",
              plugin: "echo",
              action: "info",
            });
            return `${res.status}:${res.errorCode ?? ""}`;
          },
          { timeout: 30_000, intervals: [1_000, 2_000] },
        )
        .toBe("503:PLUGIN_UNAVAILABLE");

      await page.goto(`/projects/${slug}/environments/production/components`);
      await page
        .locator('[data-testid="component.node"][data-name="echo-a"]')
        .click();
      const drawer = page.getByTestId("component.drawer");
      await expect(drawer).toBeVisible();

      await page
        .getByTestId("component.drawer.tab.plugin:echo:console")
        .click();
      await expect(drawer).toContainText(
        /Plugin "echo" is (disabled|unavailable)|disabled|unavailable/i,
        { timeout: 20_000 },
      );

      // (b) The user's running echo workload stays Running.
      const pods = await k8s.plugins.listWorkloadPods(
        `${slug}-production`,
        "echo-a",
      );
      expect(pods.some((p) => p.status?.phase === "Running")).toBe(true);

      // (c) Core Settings, Logs, and Events tabs keep working normally.
      await drawer.getByRole("tab", { name: "Settings" }).click();
      await expect(
        drawer.getByRole("tab", { name: "Settings" }),
      ).toHaveAttribute("aria-selected", "true");

      const logsRes = await request.get(
        `/api/projects/${slug}/environments/production/components/echo-a/logs`,
      );
      expect(logsRes.status()).toBe(200);
      await drawer.getByRole("tab", { name: "Logs" }).click();
      await expect(drawer.getByRole("tab", { name: "Logs" })).toHaveAttribute(
        "aria-selected",
        "true",
      );

      const eventsRes = await request.get(
        `/api/projects/${slug}/environments/production/components/echo-a/events`,
      );
      expect(eventsRes.status()).toBe(200);
      await drawer.getByRole("tab", { name: "Events" }).click();
      await expect(drawer.getByRole("tab", { name: "Events" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    } finally {
      await api.plugins.setEnabled(request, { name: "echo", enabled: true });
    }

    // Confirm plugin recovers once re-enabled.
    await k8s.plugins.waitForPluginPhase({ name: "echo", phase: "Ready" });
    await expect
      .poll(
        async () => {
          const res = await api.actions.invoke(request, {
            project: slug,
            env: "production",
            component: "echo-a",
            plugin: "echo",
            action: "info",
          });
          return res.status;
        },
        { timeout: 60_000, intervals: [2_000, 3_000] },
      )
      .toBe(200);
  });

  test("broken-plugin render crash and entry.js load crash are isolated without crashing the component drawer", async ({
    page,
    request,
    slug,
  }) => {
    const { echoV1: echoRef, broken: brokenRef } = plugins.resolveFixtureRefs();
    if (!echoRef || !brokenRef) {
      test.skip(true, "Missing echo or broken fixture OCI ref");
      return;
    }

    await api.plugins.ensureInstalled(request, {
      name: "echo",
      ref: echoRef,
    });
    await api.plugins.ensureInstalled(request, {
      name: "broken",
      ref: brokenRef,
    });
    await k8s.plugins.waitForPluginPhase({ name: "echo", phase: "Ready" });
    await k8s.plugins.waitForPluginPhase({ name: "broken", phase: "Ready" });

    await api.createProject(request, slug);
    await k8s.rbac.waitForNamespace(`${slug}-production`);

    await api.createPluginComponent(request, {
      project: slug,
      name: "broken-a",
      plugin: "broken",
      componentType: "broken",
      settings: { label: "crash-test" },
    });
    await api.createPluginComponent(request, {
      project: slug,
      name: "echo-a",
      plugin: "echo",
      componentType: "echo",
      settings: { greeting: "healthy-sibling" },
    });

    for (const component of ["broken-a", "echo-a"]) {
      await expect
        .poll(
          async () =>
            (await k8s.plugins.getInstance(`${slug}-production`, component))
              .phase ?? "",
          { timeout: 90_000, intervals: [1_000, 2_000] },
        )
        .toBe("Running");
    }

    try {
      // 1. Panel component throw is caught by PluginPanelBoundary while core tabs stay healthy.
      await page.goto(`/projects/${slug}/environments/production/components`);
      await page
        .locator('[data-testid="component.node"][data-name="broken-a"]')
        .click();
      const drawer = page.getByTestId("component.drawer");
      await expect(drawer).toBeVisible();

      await page
        .getByTestId("component.drawer.tab.plugin:broken:crash")
        .click();
      await expect(drawer).toContainText(/Failed to render "Crash Panel"/i, {
        timeout: 20_000,
      });

      await drawer.getByRole("tab", { name: "Settings" }).click();
      await expect(
        drawer.getByRole("tab", { name: "Settings" }),
      ).toHaveAttribute("aria-selected", "true");

      // 2. Throwing entry.js during dynamic import is caught by loadPluginEntry; sibling echo panel & core tabs stay healthy.
      await page.goto(
        `/projects/${slug}/environments/production/components?crashEntry=1`,
      );
      await page
        .locator('[data-testid="component.node"][data-name="broken-a"]')
        .click();
      await expect(drawer).toBeVisible();
      await expect(
        page.getByTestId("component.drawer.tab.plugin:broken:crash"),
      ).toHaveCount(0);
      await drawer.getByRole("tab", { name: "Settings" }).click();
      await expect(
        drawer.getByRole("tab", { name: "Settings" }),
      ).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("Escape");

      await page
        .locator('[data-testid="component.node"][data-name="echo-a"]')
        .click();
      await expect(drawer).toBeVisible();
      await page
        .getByTestId("component.drawer.tab.plugin:echo:console")
        .click();
      await expect(page.getByTestId("echo-info-output")).toContainText(
        "healthy-sibling",
        { timeout: 20_000 },
      );
    } finally {
      await api.plugins.remove(request, { name: "broken", force: true });
    }
  });
});

test.describe("plugins: schema migration & capability re-approval on upgrade", () => {
  test.skip(
    !plugins.hasPluginRegistry(),
    "Set E2E_PLUGIN_REGISTRY (e.g. registry.moonrake-e2e.svc.cluster.local:5000) to run plugin upgrade specs.",
  );

  test("upgrading plugin schema version runs gojq migration and records pre-migration backup annotation", async ({
    request,
    slug,
  }) => {
    const { echoV1: v1Ref, echoV2: v2Ref } = plugins.resolveFixtureRefs();
    if (!v1Ref || !v2Ref || v1Ref === v2Ref) {
      test.skip(true, "Missing distinct echo v1 and v2 OCI refs");
      return;
    }

    // Ensure echo is installed at v1.0.0 before creating the v1 component.
    await api.plugins.remove(request, { name: "echo", force: true });
    if (
      await k8s.plugins.namespaceExists(k8s.plugins.pluginNamespace("echo"))
    ) {
      await k8s.plugins.waitForNamespaceDeleted(
        k8s.plugins.pluginNamespace("echo"),
      );
    }
    await api.plugins.ensureInstalled(request, {
      name: "echo",
      ref: v1Ref,
    });
    await k8s.plugins.waitForPluginPhase({ name: "echo", phase: "Ready" });

    await api.createProject(request, slug);
    await k8s.rbac.waitForNamespace(`${slug}-production`);

    await api.createPluginComponent(request, {
      project: slug,
      name: "echo-a",
      plugin: "echo",
      componentType: "echo",
      settings: { greeting: "hi-from-v1" },
    });

    await expect
      .poll(
        async () => {
          try {
            return (
              (await k8s.plugins.getInstance(`${slug}-production`, "echo-a"))
                .phase ?? ""
            );
          } catch {
            return "";
          }
        },
        { timeout: 90_000, intervals: [1_000, 2_000] },
      )
      .toBe("Running");

    try {
      const inspected = await api.plugins.inspect(request, {
        ref: v2Ref,
        existingPlugin: "echo",
      });
      expect(inspected.ok, JSON.stringify(inspected.body)).toBe(true);
      const updated = await api.plugins.update(request, {
        name: "echo",
        ref: v2Ref,
        approvedCapabilities: inspected.data?.declaredCapabilities ?? [],
      });
      expect(updated.ok, JSON.stringify(updated.body)).toBe(true);

      await k8s.plugins.waitForPluginPhase({
        name: "echo",
        phase: "Ready",
      });

      // Wait for live in-operator gojq v1 -> v2 migration to bump schemaVersion and rename greeting -> message.
      await expect
        .poll(
          async () => {
            const comp = await k8s.plugins.getComponent(slug, "echo-a");
            return comp.schemaVersion ?? 0;
          },
          { timeout: 90_000, intervals: [1_000, 2_000] },
        )
        .toBeGreaterThanOrEqual(2);

      const migratedComp = await k8s.plugins.getComponent(slug, "echo-a");
      expect(migratedComp.settings["message"]).toBe("hi-from-v1");
      expect(migratedComp.settings["greeting"]).toBeUndefined();

      const backupJson =
        migratedComp.annotations[k8s.plugins.PRE_MIGRATION_BACKUP_ANNOTATION];
      expect(backupJson).toBeDefined();
      expect(() => JSON.parse(backupJson ?? "")).not.toThrow();
      expect(backupJson).toContain("hi-from-v1");

      await expect
        .poll(
          async () =>
            (await k8s.plugins.getInstance(`${slug}-production`, "echo-a"))
              .phase ?? "",
          { timeout: 60_000, intervals: [1_000, 2_000] },
        )
        .toBe("Running");
    } finally {
      await api.plugins.remove(request, { name: "echo", force: true });
    }
  });

  test("upgrading to a plugin version with expanded capabilities pauses in PendingApproval until re-approved in UI", async ({
    page,
    request,
  }) => {
    const { echoV1: baseRef, echoV2ExpandedPerms: expandedRef } =
      plugins.resolveFixtureRefs();
    if (!baseRef || !expandedRef || baseRef === expandedRef) {
      test.skip(
        true,
        "Missing distinct echo base and expanded-capabilities OCI refs",
      );
      return;
    }

    await api.plugins.remove(request, { name: "echo", force: true });
    if (
      await k8s.plugins.namespaceExists(k8s.plugins.pluginNamespace("echo"))
    ) {
      await k8s.plugins.waitForNamespaceDeleted(
        k8s.plugins.pluginNamespace("echo"),
      );
    }

    await api.plugins.ensureInstalled(request, {
      name: "echo",
      ref: baseRef,
    });
    await k8s.plugins.waitForPluginPhase({ name: "echo", phase: "Ready" });

    try {
      // Point Plugin CR directly at expanded-capabilities ref without approving the new jobs:run capability.
      await k8s.plugins.patchPluginRef({ name: "echo", ref: expandedRef });

      await k8s.plugins.waitForPluginPhase({
        name: "echo",
        phase: "PendingApproval",
      });

      // UI shows PendingApproval and requires explicit checkbox re-approval.
      await page.goto("/plugins");
      await expect(page.getByTestId("plugin-status-echo")).toContainText(
        /Pending approval/i,
      );

      await page.getByTestId("plugin-update-echo").click();
      await page.getByTestId("plugin-ref-input").fill(expandedRef);
      await page.getByTestId("plugin-inspect-submit").click();
      await expect(page.getByTestId("plugin-review-step")).toBeVisible({
        timeout: 30_000,
      });

      await expect(page.getByTestId("plugin-confirm-install")).toBeDisabled();
      await page.getByTestId("plugin-approve-permissions-checkbox").check();
      await expect(page.getByTestId("plugin-confirm-install")).toBeEnabled();
      await page.getByTestId("plugin-confirm-install").click();

      await k8s.plugins.waitForPluginPhase({
        name: "echo",
        phase: "Ready",
      });
      await page.reload();
      await expect(page.getByTestId("plugin-status-echo")).toContainText(
        /Ready/i,
      );
    } finally {
      await api.plugins.remove(request, { name: "echo", force: true });
    }
  });
});
