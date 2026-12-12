import { api, expect, k8s, test } from "../lib/index.ts";

test("environments and components only live in project namespaces", async () => {
  await expect(
    k8s.moonrake.createObject("default", "environments", {
      apiVersion: "moonrake.io/v1alpha1",
      kind: "Environment",
      metadata: { name: "sneaky", namespace: "default" },
    }),
  ).rejects.toThrow(/must be created in a Moonrake project namespace/);
});

test("only the operator can mark a namespace as a Moonrake namespace", async () => {
  const name = `e2e-fake-${Math.random().toString(36).slice(2, 7)}`;
  await expect(
    k8s.core().createNamespace({
      body: {
        metadata: {
          name,
          labels: {
            "moonrake.io/project": name,
            "app.kubernetes.io/managed-by": "moonrake-operator",
          },
        },
      },
    }),
  ).rejects.toThrow(/only the Moonrake operator may set/);
});

test("a project never takes over an existing namespace", async ({
  request,
}) => {
  const name = `e2e-taken-${Math.random().toString(36).slice(2, 7)}`;
  await k8s.core().createNamespace({ body: { metadata: { name } } });
  try {
    // The UI refuses up front.
    expect(
      (await request.post("/api/projects", { data: { name } })).status(),
    ).toBe(409);

    // Created directly, the Project reports the conflict and leaves the namespace alone.
    await k8s.moonrake.createClusterObject("projects", {
      apiVersion: "moonrake.io/v1alpha1",
      kind: "Project",
      metadata: { name },
    });
    await expect
      .poll(
        async () => {
          const p = await k8s.moonrake.getClusterObject("projects", name);
          const status =
            typeof p["status"] === "object" && p["status"] !== null
              ? p["status"]
              : undefined;
          const conditions =
            status && "conditions" in status && Array.isArray(status.conditions)
              ? status.conditions
              : [];
          const ready = conditions.find(
            (c): c is k8s.moonrake.Condition =>
              typeof c === "object" &&
              c !== null &&
              "type" in c &&
              c.type === "Ready",
          );
          return ready?.reason;
        },
        { timeout: 30_000 },
      )
      .toBe("NamespaceConflict");
    const ns = await k8s.core().readNamespace({ name });
    expect(ns.metadata?.labels?.["moonrake.io/project"]).toBeUndefined();
    expect(ns.metadata?.ownerReferences ?? []).toHaveLength(0);
  } finally {
    await k8s.moonrake.deleteClusterObject("projects", name).catch(() => {});
    await k8s
      .core()
      .deleteNamespace({ name })
      .catch(() => {});
  }
});

test("deleting a project removes its namespaces", async ({ request, slug }) => {
  await api.createProject(request, slug);
  await k8s.rbac.waitForNamespace(`${slug}-production`);
  await api.deleteProject(request, slug);
  for (const name of [slug, `${slug}-production`]) {
    await expect
      .poll(
        async () => {
          try {
            await k8s.core().readNamespace({ name });
            return "present";
          } catch {
            return "gone";
          }
        },
        { timeout: 120_000, intervals: [1_000, 2_000, 5_000] },
      )
      .toBe("gone");
  }
});
