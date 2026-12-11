import { MOONRAKE_NAMESPACE } from "../../config.ts";
import { api, expect, k8s, test } from "../lib/index.ts";

const ui = `system:serviceaccount:${MOONRAKE_NAMESPACE}:moonrake-ui`;
const can = (verb: string, resource: string, namespace?: string, group?: string) =>
  k8s.rbac.allowed({ user: ui, verb, resource, namespace, group });

// The UI backend acts with its own ServiceAccount after authorizing the user,
// so that account must not be able to do more than Moonrake needs.
test("the UI backend's service account is limited to Moonrake namespaces", async ({ request, slug }) => {
  await api.createProject(request, slug);
  await k8s.rbac.waitForNamespace(`${slug}-production`);

  expect(await can("get", "secrets", "default")).toBe(false);
  expect(await can("get", "secrets", "kube-system")).toBe(false);
  expect(await can("list", "secrets")).toBe(false);
  expect(await can("create", "rolebindings", slug, "rbac.authorization.k8s.io")).toBe(false);
  expect(await can("create", "clusterrolebindings", undefined, "rbac.authorization.k8s.io")).toBe(false);

  // The operator binds it in the project and its environments.
  await expect.poll(() => can("get", "secrets", slug), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => can("get", "secrets", `${slug}-production`), { timeout: 30_000 }).toBe(true);
  expect(await can("get", "pods/log", `${slug}-production`)).toBe(true);
  expect(await can("create", "subjectaccessreviews", undefined, "authorization.k8s.io")).toBe(true);
});
