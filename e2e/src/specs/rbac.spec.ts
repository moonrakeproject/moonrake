import { USERS } from "../../config.ts";
import { api, expect, k8s, test } from "../lib/index.ts";

const { bind, unbind, roleBindingExists, waitForNamespace } = k8s.rbac;
const alice = USERS.alice.subject;
const bob = USERS.bob.subject;

// Access changes reach the UI within its authorization cache TTL (5s).
const eventuallyStatus = (fn: () => Promise<number>, want: number) =>
  expect
    .poll(fn, { timeout: 20_000, intervals: [500, 1_000, 2_000] })
    .toBe(want);

/** A project with production and staging, a running podinfo Component and its namespaces. */
async function seed(
  request: Parameters<typeof api.createProject>[0],
  slug: string,
) {
  await api.createProject(request, slug);
  await api.createEnvironment(request, { project: slug, name: "staging" });
  await api.createComponent(request, { project: slug, name: "web" });
  for (const ns of [slug, `${slug}-production`, `${slug}-staging`]) {
    await waitForNamespace(ns);
  }
  await expect
    .poll(async () => (await k8s.moonrake.instancesOf(slug, "web")).length, {
      timeout: 60_000,
    })
    .toBe(2);
}

test("users without a role see nothing and cannot create projects", async ({
  request,
  slug,
  as,
}) => {
  await seed(request, slug);
  const { page, request: carol } = await as("carol");

  const projects = await (await carol.get("/api/projects")).json();
  expect(projects.map((p: { name: string }) => p.name)).not.toContain(slug);
  expect((await carol.get(`/api/projects/${slug}`)).status()).toBe(404);
  expect(
    (
      await carol.post("/api/projects", { data: { name: `${slug}-x` } })
    ).status(),
  ).toBe(403);
  expect((await carol.get("/api/registries")).status()).toBe(403);
  expect((await carol.get("/api/secret-stores")).status()).toBe(403);

  await page.goto("/");
  await expect(page.getByTestId("projects-empty")).toContainText(
    "project access",
  );
  await expect(page.getByTestId("project-create-button")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Registries" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Secrets" })).toHaveCount(0);

  await page.goto(`/projects/${slug}`);
  await expect(page.getByTestId("no-access")).toBeVisible();
});

test("a viewer can look but not change anything", async ({
  request,
  slug,
  as,
}) => {
  await seed(request, slug);
  await bind(slug, "alice", "moonrake-viewer", { user: alice });
  const { page, request: viewer } = await as("alice");
  const base = `/api/projects/${slug}`;

  await eventuallyStatus(async () => (await viewer.get(base)).status(), 200);
  expect(
    (await viewer.get(`${base}/environments/production/instances`)).status(),
  ).toBe(200);
  expect(
    (
      await viewer.get(`${base}/environments/production/components/web/logs`)
    ).status(),
  ).toBe(200);
  expect(
    (await viewer.patch(base, { data: { displayName: "x" } })).status(),
  ).toBe(403);
  expect(
    (
      await viewer.post(`${base}/components`, {
        data: {
          name: "x",
          port: 80,
          source: { config: { repo: "a/b", image: "ghcr.io/a/b" } },
        },
      })
    ).status(),
  ).toBe(403);
  expect(
    (
      await viewer.post(
        `${base}/environments/production/instances/web/redeploy`,
      )
    ).status(),
  ).toBe(403);
  expect(
    (await viewer.get(`${base}/environments/production/secrets`)).status(),
  ).toBe(403);
  expect((await viewer.delete(base)).status()).toBe(403);

  await page.goto(`/projects/${slug}/environments/production/components`);
  await expect(
    page.locator('[data-testid="component.node"][data-name="web"]'),
  ).toBeVisible();
  await expect(page.getByTestId("component.canvas.deploy")).toHaveCount(0);
  await expect(page.getByTestId("component.canvas.add")).toHaveCount(0);
  await expect(page.getByTestId("env-create-open")).toHaveCount(0);
});

test("a deployer can deploy, promote and scale, and nothing else", async ({
  request,
  slug,
  as,
}) => {
  await seed(request, slug);
  await bind(slug, "alice", "moonrake-deployer", { user: alice });
  const { request: deployer } = await as("alice");
  const instance = `/api/projects/${slug}/environments/production/instances/web`;

  await eventuallyStatus(
    async () => (await deployer.post(`${instance}/redeploy`)).status(),
    200,
  );
  const [inst] = (await k8s.moonrake.instancesOf(slug, "web")).filter(
    (i) => i.metadata.namespace === `${slug}-production`,
  );
  expect(inst.metadata.annotations?.["moonrake.io/last-actor"]).toBe(alice);

  expect(
    (await deployer.patch(instance, { data: { replicas: 2 } })).status(),
  ).toBe(200);
  expect(
    (
      await deployer.patch(instance, {
        data: { env: [{ name: "A", value: "b" }] },
      })
    ).status(),
  ).toBe(403);
  expect(
    (
      await deployer.patch(instance, { data: { domains: ["a.example.com"] } })
    ).status(),
  ).toBe(403);
  expect(
    (
      await deployer.patch(`/api/projects/${slug}/components/web`, {
        data: { port: 8080 },
      })
    ).status(),
  ).toBe(403);
  expect(
    (await deployer.delete(`/api/projects/${slug}/components/web`)).status(),
  ).toBe(403);
  expect(
    (
      await deployer.put(
        `/api/projects/${slug}/environments/production/secrets`,
        { data: { data: { K: "v" } } },
      )
    ).status(),
  ).toBe(403);
});

test("an editor can change the project but not delete it", async ({
  request,
  slug,
  as,
}) => {
  await seed(request, slug);
  await bind(slug, "alice", "moonrake-editor", { user: alice });
  const { request: editor } = await as("alice");
  const base = `/api/projects/${slug}`;

  await eventuallyStatus(
    async () =>
      (
        await editor.put(`${base}/environments/production/secrets`, {
          data: { data: { TOKEN: "t" } },
        })
      ).status(),
    200,
  );
  // Editors cannot spoof project/environment labels used by SecretStore selectors.
  expect(
    (
      await editor.patch(base, {
        data: { labels: { team: "payments" } },
      })
    ).status(),
  ).toBe(403);
  expect(
    (
      await editor.post(`${base}/components`, {
        data: {
          name: "api",
          port: 9898,
          source: {
            config: { repo: "a/b", image: "ghcr.io/stefanprodan/podinfo" },
          },
        },
      })
    ).status(),
  ).toBe(201);
  expect(
    (
      await editor.post(`${base}/environments`, { data: { name: "qa" } })
    ).status(),
  ).toBe(201);
  expect((await editor.delete(base)).status()).toBe(403);
  expect(
    (
      await editor.post("/api/registries", {
        data: { name: "x", server: "s", username: "u", password: "p" },
      })
    ).status(),
  ).toBe(403);
});

test("environment bindings: edit staging, only view production", async ({
  request,
  slug,
  as,
}) => {
  await seed(request, slug);
  await bind(`${slug}-staging`, "bob-staging", "moonrake-editor", {
    user: bob,
  });
  await bind(`${slug}-production`, "bob-production", "moonrake-viewer", {
    user: bob,
  });
  const { request: b, page } = await as("bob");
  const base = `/api/projects/${slug}`;

  await eventuallyStatus(async () => (await b.get(base)).status(), 200);
  const envs = await (await b.get(`${base}/environments`)).json();
  expect(envs.map((e: { name: string }) => e.name).sort()).toEqual([
    "production",
    "staging",
  ]);

  expect(
    (
      await b.put(`${base}/environments/staging/secrets`, {
        data: { data: { K: "v" } },
      })
    ).status(),
  ).toBe(200);
  expect(
    (
      await b.post(`${base}/environments/staging/instances/web/redeploy`)
    ).status(),
  ).toBe(200);
  await eventuallyStatus(
    async () =>
      (
        await b.patch(`${base}/environments/staging`, {
          data: { variables: [{ name: "X", value: "1" }] },
        })
      ).status(),
    200,
  );
  expect(
    (
      await b.put(`${base}/environments/production/secrets`, {
        data: { data: { K: "v" } },
      })
    ).status(),
  ).toBe(403);
  expect(
    (
      await b.post(`${base}/environments/production/instances/web/redeploy`)
    ).status(),
  ).toBe(403);
  expect(
    (await b.post(`${base}/environments`, { data: { name: "qa" } })).status(),
  ).toBe(403);
  expect(
    (
      await b.patch(`${base}/components/web`, { data: { port: 8080 } })
    ).status(),
  ).toBe(403);

  await page.goto(`/projects/${slug}/environments/staging/components`);
  await expect(page.getByTestId("component.canvas.deploy")).toBeVisible();
  await page.goto(`/projects/${slug}/environments/production/components`);
  await expect(
    page.locator('[data-testid="component.node"][data-name="web"]'),
  ).toBeVisible();
  await expect(page.getByTestId("component.canvas.deploy")).toHaveCount(0);
});

test("access to one project says nothing about another", async ({
  request,
  slug,
  as,
}) => {
  const other = `${slug}-other`;
  await seed(request, slug);
  await api.createProject(request, other);
  await waitForNamespace(`${other}-production`);
  await bind(slug, "bob", "moonrake-editor", { user: bob });
  const { request: b } = await as("bob");

  try {
    await eventuallyStatus(
      async () => (await b.get(`/api/projects/${slug}`)).status(),
      200,
    );
    expect((await b.get(`/api/projects/${other}`)).status()).toBe(404);
    expect(
      (
        await b.get(`/api/projects/${other}/environments/production/instances`)
      ).status(),
    ).toBe(403);
    expect(
      (
        await b.get(`/api/sse/projects/${other}/environments/production/status`)
      ).status(),
    ).toBe(403);
    expect((await b.delete(`/api/projects/${other}`)).status()).toBe(403);
    const names = (await (await b.get("/api/projects")).json()).map(
      (p: { name: string }) => p.name,
    );
    expect(names).toContain(slug);
    expect(names).not.toContain(other);
  } finally {
    await api.deleteProject(request, other);
  }
});

test("groups from SSO can be granted access", async ({ request, slug, as }) => {
  await seed(request, slug);
  await bind(slug, "authors", "moonrake-viewer", { group: "oidc:authors" });
  const { request: kilgore } = await as("kilgore");
  await eventuallyStatus(
    async () => (await kilgore.get(`/api/projects/${slug}`)).status(),
    200,
  );
});

test("project bindings are copied into every environment namespace", async ({
  request,
  slug,
}) => {
  await seed(request, slug);
  await bind(slug, "team", "moonrake-editor", { group: "oidc:team" });
  for (const ns of [`${slug}-production`, `${slug}-staging`]) {
    await expect
      .poll(() => roleBindingExists(ns, "moonrake-project-team"), {
        timeout: 30_000,
      })
      .toBe(true);
  }

  await api.createEnvironment(request, { project: slug, name: "qa" });
  await waitForNamespace(`${slug}-qa`);
  await expect
    .poll(() => roleBindingExists(`${slug}-qa`, "moonrake-project-team"), {
      timeout: 30_000,
    })
    .toBe(true);

  // A binding made directly in an environment namespace stays put.
  await bind(`${slug}-staging`, "local", "moonrake-viewer", {
    user: "oidc:someone",
  });

  await unbind(slug, "team");
  for (const ns of [`${slug}-production`, `${slug}-staging`, `${slug}-qa`]) {
    await expect
      .poll(() => roleBindingExists(ns, "moonrake-project-team"), {
        timeout: 30_000,
      })
      .toBe(false);
  }
  expect(await roleBindingExists(`${slug}-staging`, "local")).toBe(true);
});
