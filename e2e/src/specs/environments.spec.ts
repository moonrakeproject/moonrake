import { api, expect, test } from "../lib/index.ts";

test("environment URLs: redirects, switching and unknown environments", async ({
  page,
  request,
  slug,
}) => {
  await api.createProject(request, slug);
  await api.createEnvironment(request, { project: slug, name: "staging" });
  const base = `/projects/${slug}`;

  await page.goto(base);
  await expect(page).toHaveURL(`${base}/environments/production/components`);

  await page.goto(`${base}/environments/staging/components`);
  await expect(page.getByTestId("env-switcher")).toHaveText(/staging/i);

  await page.goto(`${base}/environments/staging/variables`);
  await page.getByTestId("env-switcher").click();
  await page.getByTestId("env-option-production").click();
  await expect(page).toHaveURL(`${base}/environments/production/variables`);

  await page.goto(`${base}/environments/nope/variables`);
  await expect(page).toHaveURL(`${base}/environments/production/variables`);

  await page.goto(`${base}/variables`);
  await expect(page).toHaveURL(`${base}/environments/production/variables`);

  await page.goto(`${base}/settings`);
  await expect(page).toHaveURL(`${base}/settings`);
  await expect(page.getByTestId("env-switcher")).toHaveCount(0);
});

test("creating an environment from the switcher selects it", async ({
  page,
  request,
  slug,
}) => {
  await api.createProject(request, slug);
  await page.goto(`/projects/${slug}`);
  await expect(page).toHaveURL(/environments\/production\/components/);

  await page.getByTestId("env-switcher").click();
  await page.getByTestId("env-create-open").click();
  await page.getByTestId("env-name-input").fill("qa");
  await page.getByTestId("env-create-submit").click();

  await expect(page).toHaveURL(`/projects/${slug}/environments/qa/components`);
  await expect(page.getByTestId("env-switcher")).toHaveText(/qa/i);
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(`/projects/${slug}/environments/qa/components`);
});
