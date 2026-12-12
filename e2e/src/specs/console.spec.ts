import { api, expect, test } from "../lib/index.ts";

// The app's pages must load without browser errors, including resources the
// Content-Security-Policy blocks.
test("the main pages load without console errors", async ({
  page,
  request,
  slug,
}) => {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text().slice(0, 200));
  });
  page.on("pageerror", (err) => errors.push(err.message));

  await api.createProject(request, slug);
  for (const path of [
    "/",
    "/registries",
    `/projects/${slug}/environments/production/components`,
    `/projects/${slug}/environments/production/variables`,
    `/projects/${slug}/settings`,
  ]) {
    await page.goto(path);
    await page.waitForLoadState("networkidle");
  }
  expect(errors).toEqual([]);
});

test("the login page loads without console errors", async ({ browser }) => {
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("console", (msg) => {
    // The session check before login is expected to be refused.
    if (msg.type() === "error" && !msg.text().includes("401"))
      errors.push(msg.text().slice(0, 200));
  });
  await page.goto("/login");
  await page.waitForLoadState("networkidle");
  await expect(page.getByTestId("login-submit")).toBeVisible();
  expect(errors).toEqual([]);
  await context.close();
});
