import { expect, type Page } from "@playwright/test";

import { DEX_PASSWORD, MOONRAKE_NAMESPACE, USERS } from "../../config.ts";
import { core } from "./k8s/client.ts";

/** The built-in admin password, from MOONRAKE_ADMIN_PASSWORD or its Secret. */
export async function adminPassword(): Promise<string> {
  if (process.env.MOONRAKE_ADMIN_PASSWORD)
    return process.env.MOONRAKE_ADMIN_PASSWORD;
  const secret = await core().readNamespacedSecret({
    name: "moonrake-ui-auth",
    namespace: MOONRAKE_NAMESPACE,
  });
  const encoded = secret.data?.password;
  if (!encoded)
    throw new Error(
      `secret ${MOONRAKE_NAMESPACE}/moonrake-ui-auth has no password`,
    );
  return Buffer.from(encoded, "base64").toString("utf8");
}

/**
 * Signs in through the UI's SSO button and the test Dex, ending on redirect.
 */
export async function loginWithDex(
  page: Page,
  user: keyof typeof USERS,
  redirect = "/",
): Promise<void> {
  const { email, connector } = USERS[user];
  await page.goto(`/login?redirect=${encodeURIComponent(redirect)}`);
  await page.getByTestId("login-sso").click();
  await page.waitForURL(/\/dex\//);
  // Dex shows its login choices as links.
  if (connector === "mock") {
    await page.getByRole("link", { name: /Log in with Example/i }).click();
  } else {
    await page.getByRole("link", { name: /Log in with Email/i }).click();
    await page.locator("input[name=login]").fill(email);
    await page.locator("input[name=password]").fill(DEX_PASSWORD);
    await page.locator("button[type=submit]").click();
  }
  await page.waitForURL((url) => !url.pathname.startsWith("/dex"));
  const escapedRedirect = redirect.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await expect(page).toHaveURL(new RegExp(`${escapedRedirect}$`));
}
