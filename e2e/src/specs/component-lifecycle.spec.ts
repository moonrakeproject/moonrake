import { component, expect, k8s, project, test } from "../lib/index.ts";

test("component lifecycle: create, observe, configure, deploy, promote, delete", async ({
  page,
  slug,
}) => {
  const proj = await project.create(page, { slug });
  const message = `hello from ${slug}`;

  await page.getByTestId("env-switcher").click();
  await page.getByTestId("env-create-open").click();
  await page.getByTestId("env-name-input").fill("staging");
  await page.getByTestId("env-create-submit").click();
  await expect(page).toHaveURL(
    `/projects/${slug}/environments/staging/components`,
  );

  const comp = await component.create(page, proj, {
    name: "web",
    repo: "stefanprodan/podinfo",
    image: "ghcr.io/stefanprodan/podinfo",
    tag: "6.7.1",
    port: 9898,
  });
  await page.keyboard.press("Escape");

  const drawer = page.getByTestId("component.drawer");

  await test.step("drawer shows live status without a reload", async () => {
    await page
      .locator(`[data-testid="component.node"][data-name="${comp}"]`)
      .click();
    await expect(page.getByTestId("instance-phase")).toHaveText(/Running/, {
      timeout: 120_000,
    });
  });

  await test.step("logs and events tabs", async () => {
    await drawer.getByRole("tab", { name: "Logs" }).click();
    await expect(drawer).toContainText("Starting podinfo", { timeout: 30_000 });
    await drawer.getByRole("tab", { name: "Events" }).click();
    await expect(drawer.getByRole("tab", { name: "Events" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  await test.step("component settings stage and deploy", async () => {
    await drawer.getByRole("tab", { name: "Settings" }).click();
    const staged = page.waitForResponse(
      (r) =>
        r
          .url()
          .endsWith(
            `/api/projects/${slug}/environments/staging/changeset/changes/component/${comp}`,
          ) && r.request().method() === "PUT",
    );
    await page.getByTestId("component-settings-save").click();
    expect((await staged).status()).toBe(200);
    await page.keyboard.press("Escape");

    await expect(page.getByTestId("changeset-bar")).toBeVisible();
    const deployed = page.waitForResponse(
      (r) =>
        r
          .url()
          .endsWith(
            `/api/projects/${slug}/environments/staging/changeset/deploy`,
          ) && r.request().method() === "POST",
    );
    await page.getByTestId("changeset-deploy-button").click();
    expect((await deployed).status()).toBe(200);
    await expect(page.getByTestId("changeset-bar")).toHaveCount(0);
  });

  await test.step("deploy redeploys the environment", async () => {
    const redeployed = page.waitForResponse(
      (r) => r.url().includes("/redeploy") && r.request().method() === "POST",
    );
    await page.getByTestId("component.canvas.deploy").click();
    expect((await redeployed).ok()).toBe(true);
  });

  await test.step("project variable", async () => {
    await page.getByRole("link", { name: "Variables" }).first().click();
    await expect(page).toHaveURL(
      `/projects/${slug}/environments/staging/variables`,
    );
    await page.getByTestId("variables-scope-project").click();
    await page.getByTestId("project-var-key").fill("PODINFO_UI_MESSAGE");
    await page.getByTestId("project-var-value").fill(message);
    await page.getByTestId("project-var-add").click();
    await expect(
      page
        .getByTestId("project-var-row")
        .filter({ hasText: "PODINFO_UI_MESSAGE" }),
    ).toBeVisible();
  });

  await test.step("promote staging to production", async () => {
    await page.getByTestId("env-switcher").click();
    await page.getByTestId("env-option-production").click();
    await expect(page).toHaveURL(
      `/projects/${slug}/environments/production/variables`,
    );
    await page.getByRole("link", { name: "Components" }).first().click();

    const promoted = page.waitForResponse(
      (r) => r.url().includes("/promote") && r.request().method() === "POST",
    );
    await page.getByTestId("component.canvas.promote").click();
    expect((await promoted).ok()).toBe(true);

    await page
      .locator(`[data-testid="component.node"][data-name="${comp}"]`)
      .click();
    await expect(page.getByTestId("instance-phase")).toHaveText(/Running/, {
      timeout: 120_000,
    });
    await page.keyboard.press("Escape");
  });

  await test.step("the app serves the project variable", async () => {
    await expect
      .poll(
        async () => {
          const fwd = await k8s.forward({
            namespace: k8s.namespaceFor(slug, "production"),
            service: comp,
            port: 9898,
          });
          try {
            const res = await fetch(`${fwd.url}/`);
            const body: unknown = await res.json();
            if (
              typeof body === "object" &&
              body !== null &&
              "message" in body &&
              typeof body.message === "string"
            ) {
              return body.message;
            }
            return null;
          } catch {
            return null;
          } finally {
            fwd.close();
          }
        },
        { timeout: 120_000, intervals: [2_000, 5_000] },
      )
      .toBe(message);
  });

  await test.step("delete the project from settings", async () => {
    await project.remove(page, slug);
    await expect
      .poll(
        async () => {
          try {
            const ns = await k8s.core().readNamespace({ name: proj.namespace });
            return ns.status?.phase ?? "Active";
          } catch {
            return "Deleted";
          }
        },
        { timeout: 60_000 },
      )
      .toMatch(/Terminating|Deleted/);
  });
});
