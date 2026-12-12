import {
  type APIRequestContext,
  test as base,
  type Page,
} from "@playwright/test";

import { storageState, type User } from "../../config.ts";
import { deleteProject } from "./api.ts";

export interface Session {
  page: Page;
  request: APIRequestContext;
}

// slug: a unique project name per test; the project is deleted afterwards.
// as: a browser session logged in as another user from the setup project.
export const test = base.extend<{
  slug: string;
  as: (user: User) => Promise<Session>;
}>({
  slug: async ({ request }, use) => {
    const slug = `e2e-${Math.random().toString(36).slice(2, 7)}`;
    try {
      await use(slug);
    } finally {
      await deleteProject(request, slug).catch(() => {});
    }
  },
  as: async ({ browser }, use) => {
    const contexts: Awaited<ReturnType<typeof browser.newContext>>[] = [];
    await use(async (user) => {
      const context = await browser.newContext({
        storageState: storageState(user),
      });
      contexts.push(context);
      return { page: await context.newPage(), request: context.request };
    });
    for (const c of contexts) await c.close();
  },
});

export { expect } from "@playwright/test";
