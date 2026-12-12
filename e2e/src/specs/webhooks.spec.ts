import { createHmac } from "node:crypto";

import { api, expect, k8s, test } from "../lib/index.ts";

test("GitHub webhook: verifies signatures and requests one redeploy per delivery", async ({
  request,
  slug,
}) => {
  const secret = "e2e-secret";
  const secretName = "github-webhook";
  const componentName = "hook";
  const repo = `e2e/${slug}`;

  // The webhook secret and the Component live in the project's namespace.
  await api.createProject(request, slug);
  await k8s.core().createNamespacedSecret({
    namespace: slug,
    body: { metadata: { name: secretName }, stringData: { secret } },
  });
  await k8s.moonrake.createObject(slug, "components", {
    apiVersion: "moonrake.io/v1alpha1",
    kind: "Component",
    metadata: { name: componentName, namespace: slug },
    spec: {
      source: {
        type: "github",
        config: { repo, image: "ghcr.io/stefanprodan/podinfo", tag: "6.7.1" },
        trigger: {
          type: "githubWebhook",
          config: {
            events: ["registry_package"],
            secretRef: { name: secretName, key: "secret" },
          },
        },
      },
      port: 9898,
      replicas: 1,
    },
  });

  const fwd = await k8s.forward({
    namespace: "moonrake",
    service: "moonrake-webhook",
    port: 80,
  });
  try {
    await expect
      .poll(
        async () =>
          (await k8s.moonrake.instancesOf(slug, componentName)).length,
        {
          timeout: 60_000,
        },
      )
      .toBeGreaterThan(0);
    const instances = (await k8s.moonrake.instancesOf(slug, componentName))
      .length;

    const send = async (
      event: string,
      delivery: string,
      body: object,
      key = secret,
    ) => {
      const raw = JSON.stringify(body);
      const signature = createHmac("sha256", key).update(raw).digest("hex");
      const res = await fetch(`${fwd.url}/hooks/github`, {
        method: "POST",
        headers: {
          "X-GitHub-Event": event,
          "X-GitHub-Delivery": delivery,
          "X-Hub-Signature-256": `sha256=${signature}`,
        },
        body: raw,
      });
      return { status: res.status, text: (await res.text()).trim() };
    };

    const published = { action: "published", repository: { full_name: repo } };
    const delivery = `${slug}-1`;

    expect(
      await send("registry_package", delivery, published, "wrong"),
    ).toEqual({
      status: 401,
      text: "invalid signature",
    });
    expect(
      await send("ping", `${slug}-0`, { repository: { full_name: repo } }),
    ).toEqual({
      status: 200,
      text: "pong",
    });
    expect(await send("registry_package", delivery, published)).toEqual({
      status: 202,
      text: `requested ${instances} instances`,
    });
    expect(await send("registry_package", delivery, published)).toEqual({
      status: 202,
      text: "requested 0 instances",
    });
    expect(
      await send("workflow_run", `${slug}-2`, {
        action: "completed",
        workflow_run: { conclusion: "success" },
        repository: { full_name: repo },
      }),
    ).toEqual({ status: 202, text: "requested 0 instances" });

    for (const inst of await k8s.moonrake.instancesOf(slug, componentName)) {
      expect(inst.metadata.annotations?.["moonrake.io/resolve-requested"]).toBe(
        delivery,
      );
    }
  } finally {
    fwd.close();
    await k8s.moonrake
      .deleteObject(slug, "components", componentName)
      .catch(() => {});
  }
});
