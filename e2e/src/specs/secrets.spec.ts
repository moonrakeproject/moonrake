import { expect, k8s, project, test } from "../lib/index.ts";

test("secrets: shared SecretStore, browser sealing, operator mirroring, and env override", async ({
  page,
  slug,
}) => {
  const proj = await project.create(page, { slug, name: `sec ${slug}` });
  const envNS = k8s.namespaceFor(slug, "production");
  await k8s.rbac.waitForNamespace(envNS);

  const storeName = `st-${slug}`.slice(0, 28).replace(/-+$/, "");
  const sharedKey = "SHARED_API_TOKEN";
  const sharedVal = `shared-val-${slug}`;
  const overrideVal = `override-val-${slug}`;

  try {
    await test.step("create shared SecretStore on /secrets and verify provider availability", async () => {
      await page.goto("/secrets");
      await page
        .getByTestId("secret-store-add-button")
        .or(page.getByTestId("secret-store-empty-add"))
        .first()
        .click();

      // Unavailable provider (vault) must be rendered disabled on the kubernetes runtime.
      await expect(page.getByTestId("secret-store-provider-vault")).toBeDisabled();
      await expect(
        page.getByTestId("secret-store-provider-kubernetes"),
      ).toBeEnabled();

      await page.getByTestId("secret-store-display-name").fill(`Store ${slug}`);
      await page.getByTestId("secret-store-name").fill(storeName);

      // Select this test project explicitly and verify live preview matches 1 project.
      await page
        .locator("label", { hasText: proj.slug })
        .locator('input[type="checkbox"]')
        .check();
      await expect(
        page.getByTestId("secret-store-access-preview"),
      ).toContainText("1 project");

      await page.getByTestId("secret-store-create-submit").click();

      // Add a write-only shared key (sealed in browser when crypto.subtle is available).
      const putKey = page.waitForResponse(
        (r) =>
          r.url().endsWith(`/api/secret-stores/${storeName}/keys`) &&
          r.request().method() === "PUT",
      );
      await page.getByTestId("secret-store-key-input").fill(sharedKey);
      await page.getByTestId("secret-store-value-input").fill(sharedVal);
      await page.getByTestId("secret-store-key-add").click();
      expect((await putKey).status()).toBe(200);

      await expect(
        page.locator(
          `[data-testid="secret-store-key-row"][data-secret-key="${sharedKey}"]`,
        ),
      ).toBeVisible();
    });

    await test.step("operator unseals store bucket without plaintext in ConfigMap and mirrors into env namespace", async () => {
      const sealedCM = await k8s.core().readNamespacedConfigMap({
        namespace: "moonrake",
        name: `moonrake-store-${storeName}-sealed-secrets`,
      });
      const sealedVal = sealedCM.data?.[sharedKey] ?? "";
      expect(sealedVal.startsWith("v1:")).toBe(true);
      expect(sealedVal).not.toContain(sharedVal);

      await expect
        .poll(
          async () => {
            try {
              const sec = await k8s.core().readNamespacedSecret({
                namespace: envNS,
                name: `moonrake-store-${storeName}-secrets`,
              });
              const raw = sec.data?.[sharedKey];
              return raw ? Buffer.from(raw, "base64").toString("utf8") : null;
            } catch {
              return null;
            }
          },
          { timeout: 30_000 },
        )
        .toBe(sharedVal);
    });

    await test.step("shared key appears under Shared filter on project Variables & Secrets tab and can be overridden", async () => {
      await page.goto(
        `/projects/${slug}/environments/production/variables?tab=secrets`,
      );
      await expect(page.getByTestId("secrets-scope-shared")).toBeVisible();
      await page.getByTestId("secrets-scope-shared").click();

      const sharedRow = page.locator(
        `[data-testid="shared-secret-row"][data-secret-key="${sharedKey}"]`,
      );
      await expect(sharedRow).toBeVisible();

      // Override the shared key at environment scope (staged in Changeset, then deploy).
      await sharedRow.getByRole("button", { name: "Override" }).click();
      await sharedRow.getByLabel(`Value for ${sharedKey}`).fill(overrideVal);
      await sharedRow.getByRole("button", { name: `Save ${sharedKey}` }).click();

      await expect(page.getByTestId("changeset-bar")).toBeVisible();
      await page.getByTestId("changeset-deploy-button").click();
      await expect(page.getByTestId("changeset-bar")).toHaveCount(0, {
        timeout: 30_000,
      });

      await expect
        .poll(
          async () => {
            try {
              const sec = await k8s.core().readNamespacedSecret({
                namespace: envNS,
                name: "moonrake-environment-secrets",
              });
              const raw = sec.data?.[sharedKey];
              return raw ? Buffer.from(raw, "base64").toString("utf8") : null;
            } catch {
              return null;
            }
          },
          { timeout: 30_000 },
        )
        .toBe(overrideVal);
    });
  } finally {
    // Clean up cluster-scoped SecretStore regardless of test outcome.
    await page.request
      .delete(`/api/secret-stores/${storeName}`)
      .catch(() => {});
  }
});
