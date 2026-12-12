import { expect, test as setup } from "@playwright/test";

import { storageState, USERS } from "../../config.ts";
import { adminPassword, loginWithDex } from "../lib/login.ts";

setup("log in as the built-in admin", async ({ page }) => {
  await page.goto("/login");
  await page.getByTestId("login-username").fill("admin");
  await page.getByTestId("login-password").fill(await adminPassword());
  await page.getByTestId("login-submit").click();
  await expect(page).toHaveURL(/\/(projects)?$/);
  await page.context().storageState({ path: storageState("admin") });
});

for (const user of Object.keys(USERS) as (keyof typeof USERS)[]) {
  setup(`log in as ${user} with SSO`, async ({ browser }) => {
    const context = await browser.newContext({
      storageState: { cookies: [], origins: [] },
    });
    const page = await context.newPage();
    await loginWithDex(page, user);
    await context.storageState({ path: storageState(user) });
    await context.close();
  });
}
