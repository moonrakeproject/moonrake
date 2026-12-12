import { expect, type Page } from "@playwright/test";

import type { ProjectHandle } from "../types.ts";

export interface CreateComponentArgs {
  name: string;
  repo: string;
  image: string;
  tag?: string;
  port: number;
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

  const createResponse = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/api/projects/${project.slug}/components`) &&
      r.request().method() === "POST" &&
      r.status() === 201,
  );
  await page.getByTestId("component-create-submit").click();
  await createResponse;

  await expect(
    page.locator(`[data-testid="component.node"][data-name="${input.name}"]`),
  ).toBeVisible({ timeout: 30_000 });

  return input.name;
}
