import { BASE_URL } from "../../config.ts";
import { api, expect, k8s, plugins, test } from "../lib/index.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

test.describe("plugins: access & validation", () => {
  test("non-admin cannot list or manage plugins and :latest tags are blocked", async ({
    page,
    request,
    as,
  }) => {
    const { page: carolPage, request: carol } = await as("carol");

    expect((await carol.get("/api/plugins")).status()).toBe(403);
    const carolInspect = await api.plugins.inspect(carol, {
      ref: "ghcr.io/moonrake/plugin-postgres:v0.1.0",
    });
    expect(carolInspect.status).toBe(403);

    await carolPage.goto("/plugins");
    await expect(carolPage.getByText("Access denied")).toBeVisible();

    // Floating :latest tag is rejected by both API and UI.
    const latestRes = await api.plugins.inspect(request, {
      ref: "ghcr.io/moonrake/plugin-postgres:latest",
    });
    expect(latestRes.status).toBe(400);

    await page.goto("/plugins");
    await expect(page.getByTestId("plugins-page")).toBeVisible();
    await page.getByTestId("plugin-install-button").click();
    await page
      .getByTestId("plugin-ref-input")
      .fill("ghcr.io/moonrake/plugin-postgres:latest");
    await expect(page.getByTestId("plugin-latest-warning")).toBeVisible();
    await expect(page.getByTestId("plugin-inspect-submit")).toBeDisabled();
  });
});

test.describe("plugins: lifecycle, wiring & safe removal", () => {
  test.skip(
    !plugins.hasPluginRegistry(),
    "Set E2E_PLUGIN_REGISTRY (e.g. ghcr.io/moonrake) to run OCI plugin lifecycle specs.",
  );

  test("install via UI and CLI, wire postgres -> keycloak, mask secrets, and safe/force remove", async ({
    page,
    request,
    slug,
  }) => {
    const postgresRef = plugins.resolvePluginRef({ name: "postgres" });
    const keycloakRef = plugins.resolvePluginRef({ name: "keycloak" });
    if (!postgresRef || !keycloakRef) {
      test.skip(true, "Missing postgres or keycloak OCI ref");
      return;
    }

    // Ensure clean starting state for postgres & keycloak plugins if present.
    await api.plugins.remove(request, { name: "postgres", force: true });
    await api.plugins.remove(request, { name: "keycloak", force: true });
    if (
      await k8s.plugins.namespaceExists(k8s.plugins.pluginNamespace("postgres"))
    ) {
      await k8s.plugins.waitForNamespaceDeleted(
        k8s.plugins.pluginNamespace("postgres"),
      );
    }
    if (
      await k8s.plugins.namespaceExists(k8s.plugins.pluginNamespace("keycloak"))
    ) {
      await k8s.plugins.waitForNamespaceDeleted(
        k8s.plugins.pluginNamespace("keycloak"),
      );
    }

    const adminAuth = await api.mintCliToken(request);
    const cli = plugins.createCliWorkspace({
      serverUrl: BASE_URL,
      auth: adminAuth,
      context: { project: slug, environment: "production" },
    });

    try {
      await api.createProject(request, slug);
      await k8s.rbac.waitForNamespace(`${slug}-production`);

      await test.step("install postgres plugin via UI with permission approval", async () => {
        await page.goto("/plugins");
        await expect(page.getByTestId("plugins-page")).toBeVisible();
        await page.getByTestId("plugin-install-button").click();

        await page.getByTestId("plugin-ref-input").fill(postgresRef);
        await page.getByTestId("plugin-inspect-submit").click();
        await expect(page.getByTestId("plugin-review-step")).toBeVisible({
          timeout: 30_000,
        });

        // Postgres requests batch/jobs permissions, so confirm stays disabled until approved.
        await expect(page.getByTestId("plugin-confirm-install")).toBeDisabled();
        await page.getByTestId("plugin-approve-permissions-checkbox").check();
        await expect(page.getByTestId("plugin-confirm-install")).toBeEnabled();
        await page.getByTestId("plugin-confirm-install").click();

        await k8s.plugins.waitForPluginPhase({
          name: "postgres",
          phase: "Ready",
        });

        // Verify isolated plugin namespace, NetworkPolicy, and plugin RBAC.
        const pgNs = k8s.plugins.pluginNamespace("postgres");
        expect(await k8s.plugins.namespaceExists(pgNs)).toBe(true);
        const netpol = await k8s.plugins.getIsolationNetworkPolicy("postgres");
        expect(netpol?.metadata?.name).toBe(
          k8s.plugins.PLUGIN_ISOLATION_NETPOL,
        );

        const roles = await k8s.plugins.listPluginRoles(
          `${slug}-production`,
          "postgres",
        );
        const bindings = await k8s.plugins.listPluginRoleBindings(
          `${slug}-production`,
          "postgres",
        );
        expect(roles.length).toBeGreaterThan(0);
        expect(bindings.length).toBeGreaterThan(0);
      });

      await test.step("install keycloak plugin via CLI and list installed plugins", async () => {
        const installRes = await plugins.runCli({
          workspace: cli,
          args: ["plugin", "install", keycloakRef, "--yes", "--json"],
        });
        expect(installRes.exitCode, installRes.stderr).toBe(0);

        await k8s.plugins.waitForPluginPhase({
          name: "keycloak",
          phase: "Ready",
        });

        const listRes = await plugins.runCli({
          workspace: cli,
          args: ["plugin", "list", "--json"],
        });
        expect(listRes.exitCode, listRes.stderr).toBe(0);
        const listed = listRes.parseJson();
        expect(Array.isArray(listed)).toBe(true);
        const names = Array.isArray(listed)
          ? listed.filter(isRecord).map((p) => readString(p, "name") ?? "")
          : [];
        expect(names).toContain("postgres");
        expect(names).toContain("keycloak");
      });

      await test.step("deploy postgres and keycloak wired via varRef output", async () => {
        // Create postgres component via CLI to verify schema validation + CLI create.
        const createPg = await plugins.runCli({
          workspace: cli,
          args: [
            "component",
            "create",
            "pg",
            "--plugin",
            "postgres",
            "--type",
            "postgres",
            "--settings",
            JSON.stringify({ database: "keycloak", storageSize: "1Gi" }),
            "--project",
            slug,
            "--json",
          ],
        });
        expect(createPg.exitCode, createPg.stderr).toBe(0);

        // Create keycloak component wired to pg via ${{ pg.DATABASE_URL }}.
        const pgDatabaseUrlRef = ["$", "{{ pg.DATABASE_URL }}"].join("");
        await api.createPluginComponent(request, {
          project: slug,
          name: "auth",
          plugin: "keycloak",
          componentType: "keycloak",
          settings: {
            databaseUrl: pgDatabaseUrlRef,
            adminUser: "admin",
          },
        });

        // Wait for postgres instance to become Running and expose outputs.
        await expect
          .poll(
            async () => {
              const inst = await api.getInstance(request, {
                project: slug,
                env: "production",
                component: "pg",
              });
              const status = isRecord(inst["status"]) ? inst["status"] : {};
              return readString(status, "phase") ?? "";
            },
            { timeout: 150_000, intervals: [2_000, 3_000] },
          )
          .toBe("Running");

        // Verify sensitive outputs (PGPASSWORD, DATABASE_URL) are masked in API.
        const pgInstance = await api.getInstance(request, {
          project: slug,
          env: "production",
          component: "pg",
        });
        const status = isRecord(pgInstance["status"])
          ? pgInstance["status"]
          : {};
        const outputs = isRecord(status["componentOutputs"])
          ? status["componentOutputs"]
          : {};
        const pgPassword = isRecord(outputs["PGPASSWORD"])
          ? outputs["PGPASSWORD"]
          : {};
        const dbUrl = isRecord(outputs["DATABASE_URL"])
          ? outputs["DATABASE_URL"]
          : {};
        expect(pgPassword["sensitive"]).toBe(true);
        expect(pgPassword["value"]).toBeUndefined();
        expect(dbUrl["sensitive"]).toBe(true);
        expect(dbUrl["value"]).toBeUndefined();

        // Verify both components and the auth -> pg edge render on the canvas.
        await page.goto(`/projects/${slug}/environments/production/components`);
        await expect(
          page.locator('[data-testid="component.node"][data-name="pg"]'),
        ).toBeVisible();
        await expect(
          page.locator('[data-testid="component.node"][data-name="auth"]'),
        ).toBeVisible();
        await expect(
          page.locator('.react-flow__edge[data-id="auth->pg"]'),
        ).toBeVisible();

        // Verify sensitive output secret values are not leaked in the component drawer.
        const prodNs = `${slug}-production`;
        const secrets = await k8s.plugins.listSecrets(prodNs);
        const credSecret = secrets.find((s) =>
          (s.metadata?.name ?? "").includes("pg"),
        );
        const rawPasswordB64 = credSecret?.data?.["password"];
        if (rawPasswordB64) {
          const decodedPassword = Buffer.from(
            rawPasswordB64,
            "base64",
          ).toString("utf8");
          await page
            .locator('[data-testid="component.node"][data-name="pg"]')
            .click();
          await expect(page.getByTestId("component.drawer")).toBeVisible();
          const drawerText =
            (await page.getByTestId("component.drawer").textContent()) ?? "";
          expect(drawerText).not.toContain(decodedPassword);
          await page.keyboard.press("Escape");
        }
      });

      await test.step("safe removal blocks with dependents tree and force remove leaves workloads intact", async () => {
        // 1. Dependents API shows Project -> Environment -> Component tree.
        const deps = await api.plugins.dependents(request, {
          name: "postgres",
        });
        expect(deps.totalComponents).toBeGreaterThanOrEqual(1);
        const projDep = deps.projects.find((p) => p.project === slug);
        expect(projDep).toBeDefined();
        const envDep = projDep?.environments.find(
          (e) => e.environment === "production",
        );
        expect(envDep?.components).toContain("pg");

        // 2. Non-forced DELETE is rejected with 409 Conflict.
        const blockedApi = await api.plugins.remove(request, {
          name: "postgres",
          force: false,
        });
        expect(blockedApi.status).toBe(409);

        // 3. Non-forced CLI remove exits non-zero and prints the dependency tree.
        const blockedCli = await plugins.runCli({
          workspace: cli,
          args: ["plugin", "remove", "postgres"],
        });
        expect(blockedCli.exitCode).not.toBe(0);
        expect(blockedCli.stderr).toContain(slug);
        expect(blockedCli.stderr).toContain("pg");

        // Snapshot workload pods, PVCs, and secrets before force removal.
        const prodNs = `${slug}-production`;
        const podsBefore = await k8s.plugins.listWorkloadPods(prodNs, "pg");
        const pvcsBefore = await k8s.plugins.listPvcs(prodNs);
        const secretsBefore = await k8s.plugins.listSecrets(prodNs);
        expect(podsBefore.length).toBeGreaterThan(0);

        // 4. UI Remove dialog displays blocked banner + dependency tree and requires confirmation.
        await page.goto("/plugins");
        await page.getByTestId("plugin-remove-postgres").click();
        await expect(
          page.getByTestId("remove-plugin-blocked-banner"),
        ).toBeVisible();
        await expect(page.getByTestId("remove-plugin-dialog")).toContainText(
          slug,
        );
        await expect(page.getByTestId("remove-plugin-dialog")).toContainText(
          "pg",
        );
        await expect(
          page.getByTestId("remove-plugin-force-submit"),
        ).toBeDisabled();

        await page.getByTestId("remove-plugin-force-ack").check();
        await page.getByTestId("remove-plugin-force-input").fill("postgres");
        await expect(
          page.getByTestId("remove-plugin-force-submit"),
        ).toBeEnabled();
        await page.getByTestId("remove-plugin-force-submit").click();

        // 5. Plugin CR and moonrake-plugin-postgres namespace are removed.
        await expect
          .poll(() => k8s.plugins.pluginExists("postgres"), { timeout: 60_000 })
          .toBe(false);
        await k8s.plugins.waitForNamespaceDeleted(
          k8s.plugins.pluginNamespace("postgres"),
        );

        // 6. Existing postgres workload pods, PVCs, and Secrets remain intact!
        const podsAfter = await k8s.plugins.listWorkloadPods(prodNs, "pg");
        const pvcsAfter = await k8s.plugins.listPvcs(prodNs);
        const secretsAfter = await k8s.plugins.listSecrets(prodNs);
        expect(podsAfter.some((p) => p.status?.phase === "Running")).toBe(true);
        expect(pvcsAfter.length).toBeGreaterThanOrEqual(pvcsBefore.length);
        expect(secretsAfter.length).toBeGreaterThanOrEqual(
          secretsBefore.length,
        );
      });
    } finally {
      cli.cleanup();
      await api.plugins.remove(request, { name: "keycloak", force: true });
      await api.plugins.remove(request, { name: "postgres", force: true });
    }
  });
});
