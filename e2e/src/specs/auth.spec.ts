import { BASE_URL } from "../../config.ts";
import { expect, test } from "../lib/index.ts";
import { adminPassword, loginWithDex } from "../lib/login.ts";

// These tests start logged out.
test.use({ storageState: { cookies: [], origins: [] } });

test("logged-out visitors are sent to the login page and back", async ({
  page,
}) => {
  await page.goto("/registries");
  await expect(page).toHaveURL(/\/login\?redirect=%2Fregistries$/);

  await page.getByTestId("login-password").fill(await adminPassword());
  await page.getByTestId("login-submit").click();
  await expect(page).toHaveURL(/\/registries$/);
});

test("a wrong password is refused", async ({ page }) => {
  await page.goto("/login");
  await page.getByTestId("login-password").fill("admin");
  await page.getByTestId("login-submit").click();
  await expect(page.getByTestId("login-error")).toContainText(
    "wrong username or password",
  );
  await expect(page).toHaveURL(/\/login/);
});

test("the session cookie is HttpOnly and SameSite=Lax, and logout ends it", async ({
  page,
  context,
}) => {
  await page.goto("/login");
  await page.getByTestId("login-password").fill(await adminPassword());
  await page.getByTestId("login-submit").click();
  await expect(page).toHaveURL(/\/(projects)?$/);

  const cookie = (await context.cookies()).find((c) =>
    c.name.includes("moonrake_session"),
  );
  expect(cookie, "session cookie").toBeDefined();
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.sameSite).toBe("Lax");
  // Served over http in the test cluster, so not Secure.
  expect(cookie?.secure).toBe(false);

  await page.getByTestId("user-menu").click();
  await expect(page.getByTestId("user-menu-identity")).toHaveText(
    "moonrake:admin",
  );
  await page.getByTestId("user-menu-logout").click();
  await expect(page).toHaveURL(/\/login/);
  expect((await page.request.get("/api/auth/me")).status()).toBe(401);
});

test("cross-site requests that change state are rejected", async () => {
  const res = await fetch(`${BASE_URL}/api/auth/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://evil.example",
      "Sec-Fetch-Site": "cross-site",
    },
    body: JSON.stringify({
      username: "admin",
      password: await adminPassword(),
    }),
  });
  expect(res.status).toBe(403);
});

test("SSO logs in and returns to the page asked for", async ({ page }) => {
  await loginWithDex(page, "carol", "/registries");
  const me = await (await page.request.get("/api/auth/me")).json();
  expect(me.user).toBe("oidc:carol@example.com");
  expect(me.method).toBe("oidc");
  expect(me.groups).toContain("moonrake:authenticated");
});
