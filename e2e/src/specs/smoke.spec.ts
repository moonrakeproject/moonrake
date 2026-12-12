import { component, k8s, project, test } from "../lib/index.ts";

test("smoke: create project + component reconciles pod via operator", async ({
  page,
  slug,
}) => {
  const proj = await project.create(page, { slug, name: `smoke ${slug}` });
  await k8s.assert.namespace(proj);

  const compName = await component.create(page, proj, {
    name: "web",
    repo: "stefanprodan/podinfo",
    image: "ghcr.io/stefanprodan/podinfo",
    tag: "6.7.1",
    port: 9898,
  });

  await k8s.assert.pod(proj, {
    component: compName,
    imageContains: "ghcr.io/stefanprodan/podinfo",
  });
});
