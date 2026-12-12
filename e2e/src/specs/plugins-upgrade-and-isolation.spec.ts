import { BASE_URL } from "../../config.ts";
import { api, expect, k8s, plugins, test } from "../lib/index.ts";

test.describe("plugins: fault isolation", () => {
  test.skip(
    !plugins.hasPluginRegistry(),
    "Set E2E_PLUGIN_REGISTRY (e.g. ghcr.io/moonrake) to run plugin fault-isolation specs.",
  );

  test("scaling plugin backend to 0 isolates 503 PLUGIN_UNAVAILABLE while workload & core tabs stay healthy", async ({
    page,
    request,
    slug,
  }) => {
    const postgresRef = plugins.resolvePluginRef({ name: "postgres" });
    if (!postgresRef) {
      test.skip(true, "Missing postgres OCI ref");
      return;
    }

    await api.plugins.ensureInstalled(request, {
      name: "postgres",
      ref: postgresRef,
    });
    await k8s.plugins.waitForPluginPhase({ name: "postgres", phase: "Ready" });

    await api.createProject(request, slug);
    await k8s.rbac.waitForNamespace(`${slug}-production`);

    await api.createPluginComponent(request, {
      project: slug,
      name: "pg",
      plugin: "postgres",
      componentType: "postgres",
      settings: { database: "app", storageSize: "1Gi" },
    });

    await expect
      .poll(
        async () => {
          const inst = await k8s.plugins.getInstance(
            `${slug}-production`,
            "pg",
          );
          return inst.phase ?? "";
        },
        { timeout: 150_000, intervals: [2_000, 3_000] },
      )
      .toBe("Running");

    // Scale plugin backend Deployment in moonrake-plugin-postgres to 0 replicas.
    const scaled = await k8s.plugins.scaleBackend({
      plugin: "postgres",
      replicas: 0,
    });
    expect(scaled.length).toBeGreaterThan(0);

    try {
      // (a) API returns 503 PLUGIN_UNAVAILABLE and panel displays isolated error state.
      await expect
        .poll(
          async () => {
            const res = await api.actions.invoke(request, {
              project: slug,
              env: "production",
              component: "pg",
              plugin: "postgres",
              action: "query",
              payload: { sql: "SELECT 1;", readOnly: true },
            });
            return `${res.status}:${res.errorCode ?? ""}`;
          },
          { timeout: 30_000, intervals: [1_000, 2_000] },
        )
        .toBe("503:PLUGIN_UNAVAILABLE");

      await page.goto(`/projects/${slug}/environments/production/components`);
      await page
        .locator('[data-testid="component.node"][data-name="pg"]')
        .click();
      const drawer = page.getByTestId("component.drawer");
      await expect(drawer).toBeVisible();

      await page
        .getByTestId("component.drawer.tab.plugin:postgres:sql-console")
        .click();
      await drawer.getByRole("button", { name: /Run Read-Only/i }).click();
      await expect(drawer).toContainText(
        /Plugin "postgres" is unavailable|unavailable/i,
        { timeout: 20_000 },
      );

      // (b) The user's running PostgreSQL workload stays Running.
      const pods = await k8s.plugins.listWorkloadPods(
        `${slug}-production`,
        "pg",
      );
      expect(pods.some((p) => p.status?.phase === "Running")).toBe(true);

      // (c) Core Settings, Logs, and Events tabs keep working normally.
      await drawer.getByRole("tab", { name: "Settings" }).click();
      await expect(
        drawer.getByRole("tab", { name: "Settings" }),
      ).toHaveAttribute("aria-selected", "true");

      const logsRes = await request.get(
        `/api/projects/${slug}/environments/production/components/pg/logs`,
      );
      expect(logsRes.status()).toBe(200);
      await drawer.getByRole("tab", { name: "Logs" }).click();
      await expect(drawer.getByRole("tab", { name: "Logs" })).toHaveAttribute(
        "aria-selected",
        "true",
      );

      const eventsRes = await request.get(
        `/api/projects/${slug}/environments/production/components/pg/events`,
      );
      expect(eventsRes.status()).toBe(200);
      await drawer.getByRole("tab", { name: "Events" }).click();
      await expect(drawer.getByRole("tab", { name: "Events" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    } finally {
      await k8s.plugins.scaleBackend({ plugin: "postgres", replicas: 1 });
    }

    // Confirm plugin recovers once scaled back to 1.
    await expect
      .poll(
        async () => {
          const res = await api.actions.invoke(request, {
            project: slug,
            env: "production",
            component: "pg",
            plugin: "postgres",
            action: "query",
            payload: { sql: "SELECT 1;", readOnly: true },
          });
          return res.status;
        },
        { timeout: 60_000, intervals: [2_000, 3_000] },
      )
      .toBe(200);
  });
});

test.describe("plugins: schema migration & permission re-approval on upgrade", () => {
  test("upgrading plugin schema version triggers MigrateSettings and records pre-migration backup annotation", async ({
    request,
    slug,
  }) => {
    const v1Ref = plugins.resolvePluginRef({ name: "postgres" });
    const v2Ref = plugins.resolvePluginRef({
      name: "postgres",
      overrideEnvVar: "E2E_PLUGIN_POSTGRES_UPGRADE_REF",
    });
    const hasDistinctUpgradeRef =
      Boolean(process.env["E2E_PLUGIN_POSTGRES_UPGRADE_REF"]?.trim()) &&
      Boolean(v1Ref) &&
      v1Ref !== v2Ref;

    test.skip(
      !hasDistinctUpgradeRef || !v1Ref || !v2Ref,
      "Set E2E_PLUGIN_REGISTRY and E2E_PLUGIN_POSTGRES_UPGRADE_REF (a schema v2 bundle) to run migration upgrade specs.",
    );
    if (!v1Ref || !v2Ref) return;

    await api.plugins.ensureInstalled(request, {
      name: "postgres",
      ref: v1Ref,
    });
    await k8s.plugins.waitForPluginPhase({ name: "postgres", phase: "Ready" });

    await api.createProject(request, slug);
    await k8s.rbac.waitForNamespace(`${slug}-production`);

    await api.createPluginComponent(request, {
      project: slug,
      name: "pg",
      plugin: "postgres",
      componentType: "postgres",
      schemaVersion: 1,
      settings: { database: "app", storageSize: "1Gi" },
    });

    await expect
      .poll(
        async () =>
          (await k8s.plugins.getInstance(`${slug}-production`, "pg")).phase ??
          "",
        { timeout: 150_000, intervals: [2_000, 3_000] },
      )
      .toBe("Running");

    const adminAuth = await api.mintCliToken(request);
    const cli = plugins.createCliWorkspace({
      serverUrl: BASE_URL,
      auth: adminAuth,
    });

    try {
      const updateRes = await plugins.runCli({
        workspace: cli,
        args: ["plugin", "update", "postgres", v2Ref, "--yes", "--json"],
      });
      expect(updateRes.exitCode, updateRes.stderr).toBe(0);

      await k8s.plugins.waitForPluginPhase({
        name: "postgres",
        phase: "Ready",
      });

      // Wait for automatic MigrateSettings ConnectRPC migration to bump schemaVersion & write backup annotation.
      await expect
        .poll(
          async () => {
            const inst = await k8s.plugins.getInstance(
              `${slug}-production`,
              "pg",
            );
            return inst.schemaVersion ?? 0;
          },
          { timeout: 120_000, intervals: [2_000, 3_000] },
        )
        .toBeGreaterThanOrEqual(2);

      const migrated = await k8s.plugins.getInstance(
        `${slug}-production`,
        "pg",
      );
      const backupJson =
        migrated.annotations[k8s.plugins.PRE_MIGRATION_BACKUP_ANNOTATION];
      expect(backupJson).toBeDefined();
      expect(() => JSON.parse(backupJson ?? "")).not.toThrow();
      expect(migrated.phase).toBe("Running");
    } finally {
      cli.cleanup();
      await api.plugins.update(request, { name: "postgres", ref: v1Ref });
    }
  });

  test("upgrading to a plugin version with expanded RBAC pauses in PendingApproval until re-approved in UI", async ({
    page,
    request,
  }) => {
    const baseRef = plugins.resolvePluginRef({ name: "postgres" });
    const expandedRef = plugins.resolvePluginRef({
      name: "postgres",
      overrideEnvVar: "E2E_PLUGIN_POSTGRES_EXPANDED_PERMS_REF",
    });
    const hasExpandedRef =
      Boolean(process.env["E2E_PLUGIN_POSTGRES_EXPANDED_PERMS_REF"]?.trim()) &&
      Boolean(baseRef) &&
      baseRef !== expandedRef;

    test.skip(
      !hasExpandedRef || !baseRef || !expandedRef,
      "Set E2E_PLUGIN_REGISTRY and E2E_PLUGIN_POSTGRES_EXPANDED_PERMS_REF to run permission expansion re-approval specs.",
    );
    if (!baseRef || !expandedRef) return;

    await api.plugins.ensureInstalled(request, {
      name: "postgres",
      ref: baseRef,
    });
    await k8s.plugins.waitForPluginPhase({ name: "postgres", phase: "Ready" });

    try {
      // Point Plugin CR directly at expanded-permissions ref without approving new rules.
      await k8s.plugins.patchPluginRef({ name: "postgres", ref: expandedRef });

      await k8s.plugins.waitForPluginPhase({
        name: "postgres",
        phase: "PendingApproval",
      });

      // UI shows PendingApproval and requires explicit checkbox re-approval.
      await page.goto("/plugins");
      await expect(page.getByTestId("plugin-status-postgres")).toContainText(
        /Pending approval/i,
      );

      await page.getByTestId("plugin-update-postgres").click();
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
        name: "postgres",
        phase: "Ready",
      });
      await expect(page.getByTestId("plugin-status-postgres")).toContainText(
        /Ready/i,
      );
    } finally {
      const inspectedBase = await api.plugins.inspect(request, {
        ref: baseRef,
      });
      if (inspectedBase.ok && inspectedBase.data) {
        await api.plugins.update(request, {
          name: "postgres",
          ref: baseRef,
          approvedPermissions: inspectedBase.data.declaredPermissions,
        });
      }
    }
  });
});
