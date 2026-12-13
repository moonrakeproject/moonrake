import { USERS } from "../../config.ts";
import { api, component, expect, k8s, project, test } from "../lib/index.ts";

test("changesets: stage component, env var, and secret; viewer sees masked diff; discard item; deploy and GC", async ({
  page,
  request,
  as,
  slug,
}) => {
  const proj = await project.create(page, { slug, name: `cs ${slug}` });
  const envNS = k8s.namespaceFor(slug, "production");
  await k8s.rbac.waitForNamespace(envNS);

  // Grant bob viewer access on the project so we can verify read-only diff + zero secret leakage
  // (carol is reserved as the zero-role user for parallel rbac.spec.ts tests).
  await k8s.rbac.bind(slug, "bob-viewer", "moonrake-viewer", {
    user: USERS.bob.subject,
  });
  const { page: viewerPage, request: viewerReq } = await as("bob");

  const secretValue = `super-secret-${slug}`;
  const envVarValue = `staged-greeting-${slug}`;

  await test.step("stage two components, an env variable, and an env secret without deploying live", async () => {
    await component.create(page, proj, {
      name: "web",
      repo: "stefanprodan/podinfo",
      image: "ghcr.io/stefanprodan/podinfo",
      tag: "6.7.1",
      port: 9898,
      deploy: false,
    });
    await page.keyboard.press("Escape");

    // Staged component shows New badge on canvas, and is NOT yet created as a live Component CR.
    const webNode = page.locator(
      `[data-testid="component.node"][data-name="web"]`,
    );
    await expect(webNode).toHaveAttribute("data-staged-op", "create");
    await expect(page.getByTestId("component-staged-badge").first()).toHaveText(
      "New",
    );
    expect(await k8s.moonrake.getObject(slug, "components", "web")).toBeNull();

    // Stage a second component that we will discard before deploy.
    await component.create(page, proj, {
      name: "scratch",
      repo: "stefanprodan/podinfo",
      image: "ghcr.io/stefanprodan/podinfo",
      tag: "6.7.1",
      port: 9898,
      deploy: false,
    });
    await page.keyboard.press("Escape");

    // Stage an environment variable and an environment secret on the Variables page.
    await page.getByRole("link", { name: "Variables" }).first().click();
    await expect(page).toHaveURL(
      `/projects/${slug}/environments/production/variables`,
    );

    const stageEnvVar = page.waitForResponse(
      (r) =>
        r
          .url()
          .endsWith(
            `/api/projects/${slug}/environments/production/changeset/changes/environment/production`,
          ) && r.request().method() === "PUT",
    );
    await page.getByTestId("env-var-key").fill("PODINFO_UI_MESSAGE");
    await page.getByTestId("env-var-value").fill(envVarValue);
    await page.getByTestId("env-var-add").click();
    expect((await stageEnvVar).status()).toBe(200);

    const stageSecret = page.waitForResponse(
      (r) =>
        r
          .url()
          .endsWith(
            `/api/projects/${slug}/environments/production/changeset/changes/secret/API_KEY`,
          ) && r.request().method() === "PUT",
    );
    await page.getByTestId("variables-tab-secrets").click();
    await page.getByTestId("env-secret-key").fill("API_KEY");
    await page.getByTestId("env-secret-value").fill(secretValue);
    await page.getByTestId("env-secret-save").click();
    expect((await stageSecret).status()).toBe(200);

    await expect(page.getByTestId("changeset-bar")).toBeVisible();
    await expect(page.getByTestId("changeset-count")).toContainText("4");
  });

  await test.step("Changeset CRD and ownerReference-linked sealed ConfigMap exist in Kubernetes without plaintext", async () => {
    const csObj = await k8s.moonrake.getObject(envNS, "changesets", "pending");
    expect(csObj).not.toBeNull();
    // Plaintext secret value must NEVER appear in the Changeset CR.
    expect(JSON.stringify(csObj)).not.toContain(secretValue);

    const companion = await k8s.core().readNamespacedConfigMap({
      namespace: envNS,
      name: "changeset-pending-sealed-secrets",
    });
    const owners = companion.metadata?.ownerReferences ?? [];
    expect(
      owners.some((o) => o.kind === "Changeset" && o.name === "pending"),
    ).toBe(true);
    // Stored value must be sealed ciphertext, never plaintext.
    expect(companion.data?.["env__API_KEY"] ?? "").toMatch(/^v1:/);
    expect(JSON.stringify(companion.data)).not.toContain(secretValue);

    // Companion sealed ConfigMap must NOT appear in the user-facing env secrets list API.
    const secretsRes = await request.get(
      `/api/projects/${slug}/environments/production/secrets`,
    );
    expect(secretsRes.status()).toBe(200);
    expect(await secretsRes.text()).not.toContain(
      "changeset-pending-sealed-secrets",
    );
  });

  await test.step("viewer sees masked diff in UI/API and cannot mutate or deploy", async () => {
    await expect
      .poll(
        async () =>
          (
            await viewerReq.get(
              `/api/projects/${slug}/environments/production/changeset`,
            )
          ).status(),
        { timeout: 20_000, intervals: [500, 1_000, 2_000] },
      )
      .toBe(200);
    const csRes = await viewerReq.get(
      `/api/projects/${slug}/environments/production/changeset`,
    );
    expect(csRes.status()).toBe(200);
    const bodyText = await csRes.text();
    expect(bodyText).toContain("API_KEY");
    expect(bodyText).not.toContain(secretValue);

    // Viewer cannot stage, discard, or deploy.
    const stageAttempt = await viewerReq.put(
      `/api/projects/${slug}/environments/production/changeset/changes/component/nope`,
      { data: { operation: "delete" } },
    );
    expect(stageAttempt.status()).toBe(403);
    const deployAttempt = await viewerReq.post(
      `/api/projects/${slug}/environments/production/changeset/deploy`,
    );
    expect(deployAttempt.status()).toBe(403);

    // Viewer sees the floating bar with Review only (no Discard / Deploy buttons).
    await viewerPage.goto(
      `/projects/${slug}/environments/production/components`,
    );
    await expect(viewerPage.getByTestId("changeset-bar")).toBeVisible({
      timeout: 15_000,
    });
    await expect(viewerPage.getByTestId("changeset-deploy-button")).toHaveCount(
      0,
    );
    await expect(
      viewerPage.getByTestId("changeset-discard-all-button"),
    ).toHaveCount(0);

    await viewerPage.getByTestId("changeset-review-button").click();
    const dialog = viewerPage.getByTestId("changeset-review-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("API_KEY");
    await expect(dialog).not.toContainText(secretValue);
  });

  await test.step("discard one staged component in Review dialog, then deploy remaining changes", async () => {
    await page.getByRole("link", { name: "Components" }).first().click();
    await expect(page.getByTestId("changeset-bar")).toBeVisible();
    await page.getByTestId("changeset-review-button").click();

    const dialog = page.getByTestId("changeset-review-dialog");
    await expect(dialog).toBeVisible();
    const scratchRow = dialog.locator(
      `[data-testid="changeset-item"][data-kind="component"][data-name="scratch"]`,
    );
    await expect(scratchRow).toBeVisible();

    const discardRes = page.waitForResponse(
      (r) =>
        r
          .url()
          .endsWith(
            `/api/projects/${slug}/environments/production/changeset/changes/component/scratch`,
          ) && r.request().method() === "DELETE",
    );
    await scratchRow.getByTestId("changeset-discard-item").click();
    expect((await discardRes).status()).toBe(200);
    await expect(scratchRow).toHaveCount(0);

    const deployRes = page.waitForResponse(
      (r) =>
        r
          .url()
          .endsWith(
            `/api/projects/${slug}/environments/production/changeset/deploy`,
          ) && r.request().method() === "POST",
    );
    await page.getByTestId("changeset-review-deploy-button").click();
    expect((await deployRes).status()).toBe(200);

    await expect(page.getByTestId("changeset-bar")).toHaveCount(0, {
      timeout: 15_000,
    });
  });

  await test.step("deployed resources reconcile live and Changeset + companion Secret are cleaned up", async () => {
    // Discarded component was never created.
    expect(
      await k8s.moonrake.getObject(slug, "components", "scratch"),
    ).toBeNull();

    // Deployed component reconciles a Running Pod.
    await k8s.assert.pod(proj, {
      component: "web",
      imageContains: "ghcr.io/stefanprodan/podinfo",
    });

    // Operator unseals staged env secret into moonrake-environment-secrets with the real value.
    await expect
      .poll(
        async () => {
          try {
            const liveSecret = await k8s.core().readNamespacedSecret({
              namespace: envNS,
              name: "moonrake-environment-secrets",
            });
            return Buffer.from(
              liveSecret.data?.["API_KEY"] ?? "",
              "base64",
            ).toString("utf8");
          } catch {
            return "";
          }
        },
        { timeout: 15_000 },
      )
      .toBe(secretValue);

    // Changeset/pending and its companion sealed ConfigMap are gone.
    await expect
      .poll(
        async () =>
          await k8s.moonrake.getObject(envNS, "changesets", "pending"),
        { timeout: 15_000 },
      )
      .toBeNull();
    await expect
      .poll(
        async () => {
          try {
            await k8s.core().readNamespacedConfigMap({
              namespace: envNS,
              name: "changeset-pending-sealed-secrets",
            });
            return true;
          } catch {
            return false;
          }
        },
        { timeout: 15_000 },
      )
      .toBe(false);

    // Clean up project.
    await api.deleteProject(request, slug);
  });
});
