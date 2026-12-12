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
      ref: "registry.moonrake-e2e.svc.cluster.local:5000/plugin-echo:1.0.0",
    });
    expect(carolInspect.status).toBe(403);

    await carolPage.goto("/plugins");
    await expect(carolPage.getByText("Access denied")).toBeVisible();

    // Floating :latest tag is rejected by both API and UI.
    const latestRes = await api.plugins.inspect(request, {
      ref: "registry.moonrake-e2e.svc.cluster.local:5000/plugin-echo:latest",
    });
    expect(latestRes.status).toBe(400);

    await page.goto("/plugins");
    await expect(page.getByTestId("plugins-page")).toBeVisible();
    await page.getByTestId("plugin-install-button").click();
    await page
      .getByTestId("plugin-ref-input")
      .fill("registry.moonrake-e2e.svc.cluster.local:5000/plugin-echo:latest");
    await expect(page.getByTestId("plugin-latest-warning")).toBeVisible();
    await expect(page.getByTestId("plugin-inspect-submit")).toBeDisabled();
  });
});

test.describe("plugins: lifecycle, wiring & safe removal", () => {
  test.skip(
    !plugins.hasPluginRegistry(),
    "Set E2E_PLUGIN_REGISTRY (e.g. registry.moonrake-e2e.svc.cluster.local:5000) to run OCI plugin lifecycle specs.",
  );

  test("install via UI and CLI, verify hardened backend, wire echo-a -> echo-b, mask secrets, and safe/force remove", async ({
    page,
    request,
    slug,
  }) => {
    const { echoV1: echoRef, broken: brokenRef } = plugins.resolveFixtureRefs();
    if (!echoRef || !brokenRef) {
      test.skip(true, "Missing echo or broken fixture OCI ref");
      return;
    }

    // Ensure clean starting state for echo & broken plugins if present.
    await api.plugins.remove(request, { name: "echo", force: true });
    await api.plugins.remove(request, { name: "broken", force: true });
    if (
      await k8s.plugins.namespaceExists(k8s.plugins.pluginNamespace("echo"))
    ) {
      await k8s.plugins.waitForNamespaceDeleted(
        k8s.plugins.pluginNamespace("echo"),
      );
    }
    if (
      await k8s.plugins.namespaceExists(k8s.plugins.pluginNamespace("broken"))
    ) {
      await k8s.plugins.waitForNamespaceDeleted(
        k8s.plugins.pluginNamespace("broken"),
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

      await test.step("install echo plugin via UI with capability approval and verify hardened Kubernetes-free backend", async () => {
        await page.goto("/plugins");
        await expect(page.getByTestId("plugins-page")).toBeVisible();
        await page.getByTestId("plugin-install-button").click();

        await page.getByTestId("plugin-ref-input").fill(echoRef);
        await page.getByTestId("plugin-inspect-submit").click();
        await expect(page.getByTestId("plugin-review-step")).toBeVisible({
          timeout: 30_000,
        });

        // Echo declares the component:read capability, so confirm stays disabled until approved.
        await expect(page.getByTestId("plugin-confirm-install")).toBeDisabled();
        await page.getByTestId("plugin-approve-permissions-checkbox").check();
        await expect(page.getByTestId("plugin-confirm-install")).toBeEnabled();
        await page.getByTestId("plugin-confirm-install").click();

        await k8s.plugins.waitForPluginPhase({
          name: "echo",
          phase: "Ready",
        });

        // Verify isolated plugin namespace, NetworkPolicy, hardened backend Deployment/Service, and zero env RBAC.
        const echoNs = k8s.plugins.pluginNamespace("echo");
        expect(await k8s.plugins.namespaceExists(echoNs)).toBe(true);
        const netpol = await k8s.plugins.getIsolationNetworkPolicy("echo");
        expect(netpol?.metadata?.name).toBe(
          k8s.plugins.PLUGIN_ISOLATION_NETPOL,
        );

        const deployments = await k8s.plugins.listBackendDeployments("echo");
        expect(deployments.length).toBe(1);
        const podSpec = deployments[0]?.spec?.template?.spec;
        expect(podSpec?.automountServiceAccountToken).toBe(false);
        expect(podSpec?.securityContext?.runAsNonRoot).toBe(true);
        const container = podSpec?.containers?.[0];
        expect(container?.securityContext?.allowPrivilegeEscalation).toBe(
          false,
        );
        expect(container?.securityContext?.readOnlyRootFilesystem).toBe(true);
        expect(container?.securityContext?.capabilities?.drop).toContain("ALL");

        const services = await k8s.plugins.listBackendServices("echo");
        expect(services.some((s) => s.metadata?.name === "echo")).toBe(true);

        const roles = await k8s.plugins.listPluginRoles(
          `${slug}-production`,
          "echo",
        );
        const bindings = await k8s.plugins.listPluginRoleBindings(
          `${slug}-production`,
          "echo",
        );
        expect(roles).toHaveLength(0);
        expect(bindings).toHaveLength(0);
      });

      await test.step("install broken plugin via CLI and list installed plugins", async () => {
        const installRes = await plugins.runCli({
          workspace: cli,
          args: ["plugin", "install", brokenRef, "--yes", "--json"],
        });
        expect(installRes.exitCode, installRes.stderr).toBe(0);

        await k8s.plugins.waitForPluginPhase({
          name: "broken",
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
        expect(names).toContain("echo");
        expect(names).toContain("broken");
      });

      await test.step("deploy echo-a and echo-b wired via varRef output and verify secret masking", async () => {
        const secretToken = `e2e-secret-${slug}`;

        // Create echo-a component via CLI to verify schema validation + CLI create.
        const createEchoA = await plugins.runCli({
          workspace: cli,
          args: [
            "component",
            "create",
            "echo-a",
            "--plugin",
            "echo",
            "--type",
            "echo",
            "--settings",
            JSON.stringify({ greeting: "from-a", secretToken }),
            "--project",
            slug,
            "--json",
          ],
        });
        expect(createEchoA.exitCode, createEchoA.stderr).toBe(0);

        // Create echo-b component wired to echo-a via ${{ echo-a.ECHO_URL }}.
        const echoAUrlRef = ["$", "{{ echo-a.ECHO_URL }}"].join("");
        await api.createPluginComponent(request, {
          project: slug,
          name: "echo-b",
          plugin: "echo",
          componentType: "echo",
          settings: {
            greeting: "from-b",
            upstreamUrl: echoAUrlRef,
          },
        });

        // Wait for both echo-a and echo-b instances to become Running.
        for (const component of ["echo-a", "echo-b"]) {
          await expect
            .poll(
              async () => {
                const inst = await api.getInstance(request, {
                  project: slug,
                  env: "production",
                  component,
                });
                const status = isRecord(inst["status"]) ? inst["status"] : {};
                return readString(status, "phase") ?? "";
              },
              { timeout: 90_000, intervals: [1_000, 2_000] },
            )
            .toBe("Running");
        }

        // Verify non-sensitive outputs are exposed and ECHO_SECRET is masked in API.
        const echoAInstance = await api.getInstance(request, {
          project: slug,
          env: "production",
          component: "echo-a",
        });
        const status = isRecord(echoAInstance["status"])
          ? echoAInstance["status"]
          : {};
        const outputs = isRecord(status["componentOutputs"])
          ? status["componentOutputs"]
          : {};
        const echoHost = isRecord(outputs["ECHO_HOST"])
          ? outputs["ECHO_HOST"]
          : {};
        const echoUrl = isRecord(outputs["ECHO_URL"])
          ? outputs["ECHO_URL"]
          : {};
        const echoSecret = isRecord(outputs["ECHO_SECRET"])
          ? outputs["ECHO_SECRET"]
          : {};
        expect(echoHost["sensitive"]).toBe(false);
        expect(readString(echoHost, "value")).toContain(
          `echo-a.${slug}-production.svc`,
        );
        expect(echoUrl["sensitive"]).toBe(false);
        expect(readString(echoUrl, "value")).toContain(":8080");
        expect(echoSecret["sensitive"]).toBe(true);
        expect(echoSecret["value"]).toBeUndefined();

        // Verify echo-b's resolved upstreamUrl via echo/info action matches echo-a's ECHO_URL.
        await expect
          .poll(
            async () => {
              const infoRes = await api.actions.invoke(request, {
                project: slug,
                env: "production",
                component: "echo-b",
                plugin: "echo",
                action: "info",
              });
              if (!infoRes.ok || !isRecord(infoRes.result)) {
                return "";
              }
              const settings = isRecord(infoRes.result["settings"])
                ? infoRes.result["settings"]
                : {};
              return readString(settings, "upstreamUrl") ?? "";
            },
            { timeout: 30_000, intervals: [1_000, 2_000] },
          )
          .toBe(readString(echoUrl, "value"));

        // Verify both components and the echo-b -> echo-a edge render on the canvas.
        await page.goto(`/projects/${slug}/environments/production/components`);
        await expect(
          page.locator('[data-testid="component.node"][data-name="echo-a"]'),
        ).toBeVisible();
        await expect(
          page.locator('[data-testid="component.node"][data-name="echo-b"]'),
        ).toBeVisible();
        await expect(
          page.locator('.react-flow__edge[data-id="echo-b->echo-a"]'),
        ).toBeVisible();

        // Verify sensitive secret token value is never leaked in the component drawer.
        await page
          .locator('[data-testid="component.node"][data-name="echo-a"]')
          .click();
        await expect(page.getByTestId("component.drawer")).toBeVisible();
        const drawerText =
          (await page.getByTestId("component.drawer").textContent()) ?? "";
        expect(drawerText).not.toContain(secretToken);
        await page.keyboard.press("Escape");
      });

      await test.step("safe removal blocks with dependents tree and force remove leaves workloads intact", async () => {
        // 1. Dependents API shows Project -> Environment -> Component tree.
        const deps = await api.plugins.dependents(request, {
          name: "echo",
        });
        expect(deps.totalComponents).toBeGreaterThanOrEqual(2);
        const projDep = deps.projects.find((p) => p.project === slug);
        expect(projDep).toBeDefined();
        const envDep = projDep?.environments.find(
          (e) => e.environment === "production",
        );
        expect(envDep?.components).toContain("echo-a");
        expect(envDep?.components).toContain("echo-b");

        // 2. Non-forced DELETE is rejected with 409 Conflict.
        const blockedApi = await api.plugins.remove(request, {
          name: "echo",
          force: false,
        });
        expect(blockedApi.status).toBe(409);

        // 3. Non-forced CLI remove exits non-zero and prints the dependency tree.
        const blockedCli = await plugins.runCli({
          workspace: cli,
          args: ["plugin", "remove", "echo"],
        });
        expect(blockedCli.exitCode).not.toBe(0);
        expect(blockedCli.stderr).toContain(slug);
        expect(blockedCli.stderr).toContain("echo-a");

        // Snapshot workload pods and secrets before force removal.
        const prodNs = `${slug}-production`;
        const podsBefore = await k8s.plugins.listWorkloadPods(prodNs, "echo-a");
        const secretsBefore = await k8s.plugins.listSecrets(prodNs);
        expect(podsBefore.length).toBeGreaterThan(0);

        // 4. UI Remove dialog displays blocked banner + dependency tree and requires confirmation.
        await page.goto("/plugins");
        await page.getByTestId("plugin-remove-echo").click();
        await expect(
          page.getByTestId("remove-plugin-blocked-banner"),
        ).toBeVisible();
        await expect(page.getByTestId("remove-plugin-dialog")).toContainText(
          slug,
        );
        await expect(page.getByTestId("remove-plugin-dialog")).toContainText(
          "echo-a",
        );
        await expect(
          page.getByTestId("remove-plugin-force-submit"),
        ).toBeDisabled();

        await page.getByTestId("remove-plugin-force-ack").check();
        await page.getByTestId("remove-plugin-force-input").fill("echo");
        await expect(
          page.getByTestId("remove-plugin-force-submit"),
        ).toBeEnabled();
        await page.getByTestId("remove-plugin-force-submit").click();

        // 5. Plugin CR and moonrake-plugin-echo namespace are removed.
        await expect
          .poll(() => k8s.plugins.pluginExists("echo"), { timeout: 60_000 })
          .toBe(false);
        await k8s.plugins.waitForNamespaceDeleted(
          k8s.plugins.pluginNamespace("echo"),
        );

        // 6. Existing echo-a workload pods and Secrets remain intact!
        const podsAfter = await k8s.plugins.listWorkloadPods(prodNs, "echo-a");
        const secretsAfter = await k8s.plugins.listSecrets(prodNs);
        expect(podsAfter.some((p) => p.status?.phase === "Running")).toBe(true);
        expect(secretsAfter.length).toBeGreaterThanOrEqual(
          secretsBefore.length,
        );
      });
    } finally {
      cli.cleanup();
      await api.plugins.remove(request, { name: "broken", force: true });
      await api.plugins.remove(request, { name: "echo", force: true });
    }
  });
});
