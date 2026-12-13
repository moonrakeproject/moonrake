import { BASE_URL } from "../../config.ts";
import { expect, k8s, test } from "../lib/index.ts";

test("the API needs a session, the web app and health check do not", async () => {
  // Plain fetch: no cookies from the suite's logged-in session.
  expect((await fetch(`${BASE_URL}/healthz`)).ok).toBe(true);
  expect((await fetch(`${BASE_URL}/api/projects`)).status).toBe(401);
  expect((await fetch(`${BASE_URL}/api/auth/me`)).status).toBe(401);
  expect((await fetch(`${BASE_URL}/api/registries`)).status).toBe(401);
  const app = await fetch(`${BASE_URL}/`);
  expect(app.status).toBe(200);
  expect(app.headers.get("content-security-policy")).toContain(
    "default-src 'self'",
  );
});

test("basic auth with the old default login is not accepted", async () => {
  const res = await fetch(`${BASE_URL}/api/projects`, {
    headers: {
      Authorization: `Basic ${Buffer.from("admin:admin").toString("base64")}`,
    },
  });
  expect(res.status).toBe(401);
});

test("system namespace names are reserved for projects", async ({
  request,
}) => {
  for (const name of ["kube", "default", "kube-tools", "moonrake-plugin"]) {
    const res = await request.post("/api/projects", { data: { name } });
    expect(res.status(), name).toBeGreaterThanOrEqual(400);
  }
  await expect(
    k8s.moonrake.createClusterObject("projects", {
      apiVersion: "moonrake.io/v1alpha1",
      kind: "Project",
      metadata: { name: "kube-x" },
      spec: {},
    }),
  ).rejects.toThrow(/name is reserved/);
});
