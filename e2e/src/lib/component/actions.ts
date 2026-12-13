import { expect, type Page } from "@playwright/test";

import type { ProjectHandle } from "../types.ts";

export interface CreateComponentArgs {
  name: string;
  repo: string;
  image: string;
  tag?: string;
  port: number;
  deploy?: boolean;
}

export async function create(
  page: Page,
  project: ProjectHandle,
  input: CreateComponentArgs,
): Promise<string> {
  await page.getByTestId("component.canvas.add").click();
  await page.getByTestId("component-name-input").fill(input.name);
  await page.getByTestId("component-repo-input").fill(input.repo);
  await page.getByTestId("component-image-input").fill(input.image);
  if (input.tag) {
    await page.getByTestId("component-tag-input").fill(input.tag);
  }
  await page.getByTestId("component-port-input").fill(String(input.port));

  const stageResponse = page.waitForResponse(
    (r) =>
      r.url().includes(`/api/projects/${project.slug}/environments/`) &&
      r.url().endsWith(`/changeset/changes/component/${input.name}`) &&
      r.request().method() === "PUT" &&
      r.status() === 200,
  );
  await page.getByTestId("component-create-submit").click();
  await stageResponse;

  await expect(
    page.locator(`[data-testid="component.node"][data-name="${input.name}"]`),
  ).toBeVisible({ timeout: 30_000 });

  if (input.deploy !== false) {
    await expect(page.getByTestId("changeset-bar")).toBeVisible({
      timeout: 15_000,
    });
    const deployResponse = page.waitForResponse(
      (r) =>
        r.url().includes(`/api/projects/${project.slug}/environments/`) &&
        r.url().endsWith("/changeset/deploy") &&
        r.request().method() === "POST" &&
        r.status() === 200,
    );
    await page.getByTestId("changeset-deploy-button").click();
    await deployResponse;
    await expect(page.getByTestId("changeset-bar")).toHaveCount(0, {
      timeout: 15_000,
    });
  }

  return input.name;
}
