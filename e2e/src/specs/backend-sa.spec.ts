import { MOONRAKE_NAMESPACE } from "../../config.ts";
import { api, expect, k8s, test } from "../lib/index.ts";

const ui = `system:serviceaccount:${MOONRAKE_NAMESPACE}:moonrake-ui`;
const can = (
  verb: string,
  resource: string,
  namespace?: string,
  group?: string,
  subresource?: string,
) =>
  k8s.rbac.allowed({ user: ui, verb, resource, namespace, group, subresource });

// The UI backend ServiceAccount keeps read-only discovery, SAR, release-namespace
// auth/registry Secrets, and (when enabled) user/group impersonation. Writes and
// project/environment reads run as the signed-in user instead.
test("the UI backend's service account is strictly scoped for user impersonation", async ({
  request,
  slug,
}) => {
  await api.createProject(request, slug);
  await k8s.rbac.waitForNamespace(`${slug}-production`);

  // Cannot write Moonrake CRDs.
  expect(await can("create", "projects", undefined, "moonrake.io")).toBe(false);
  expect(await can("update", "projects", undefined, "moonrake.io")).toBe(false);
  expect(await can("delete", "projects", undefined, "moonrake.io")).toBe(false);
  expect(await can("create", "components", slug, "moonrake.io")).toBe(false);
  expect(await can("delete", "components", slug, "moonrake.io")).toBe(false);
  expect(
    await can("create", "instances", `${slug}-production`, "moonrake.io"),
  ).toBe(false);
  expect(
    await can("delete", "instances", `${slug}-production`, "moonrake.io"),
  ).toBe(false);

  // Cannot read or write Secrets in project, environment, default, kube-system, or cluster-wide.
  expect(await can("get", "secrets", "default")).toBe(false);
  expect(await can("get", "secrets", "kube-system")).toBe(false);
  expect(await can("list", "secrets")).toBe(false);
  expect(await can("get", "secrets", slug)).toBe(false);
  expect(await can("create", "secrets", slug)).toBe(false);
  expect(await can("get", "secrets", `${slug}-production`)).toBe(false);
  expect(await can("create", "secrets", `${slug}-production`)).toBe(false);
  expect(await can("get", "pods", `${slug}-production`, "", "log")).toBe(false);

  // Cannot create RBAC objects.
  expect(
    await can("create", "rolebindings", slug, "rbac.authorization.k8s.io"),
  ).toBe(false);
  expect(
    await can(
      "create",
      "rolebindings",
      `${slug}-production`,
      "rbac.authorization.k8s.io",
    ),
  ).toBe(false);
  expect(await can("create", "roles", slug, "rbac.authorization.k8s.io")).toBe(
    false,
  );
  expect(
    await can(
      "create",
      "clusterrolebindings",
      undefined,
      "rbac.authorization.k8s.io",
    ),
  ).toBe(false);

  // Cannot impersonate ServiceAccounts, UIDs, or user extras.
  expect(await can("impersonate", "serviceaccounts")).toBe(false);
  expect(await can("impersonate", "serviceaccounts", MOONRAKE_NAMESPACE)).toBe(
    false,
  );
  expect(await can("impersonate", "uids")).toBe(false);
  expect(
    await can("impersonate", "userextras", undefined, "authentication.k8s.io"),
  ).toBe(false);

  // Can perform read-only discovery, SAR, release-namespace Secrets, and user/group impersonation.
  expect(await can("list", "projects", undefined, "moonrake.io")).toBe(true);
  expect(await can("list", "environments", undefined, "moonrake.io")).toBe(
    true,
  );
  expect(await can("list", "components", undefined, "moonrake.io")).toBe(true);
  expect(await can("list", "instances", undefined, "moonrake.io")).toBe(true);
  expect(await can("list", "plugins", undefined, "moonrake.io")).toBe(true);
  expect(await can("list", "namespaces")).toBe(true);
  expect(await can("get", "secrets", MOONRAKE_NAMESPACE)).toBe(true);
  expect(
    await can(
      "create",
      "subjectaccessreviews",
      undefined,
      "authorization.k8s.io",
    ),
  ).toBe(true);

  if (process.env.MOONRAKE_IMPERSONATION_ENABLED !== "false") {
    expect(await can("impersonate", "users")).toBe(true);
    expect(await can("impersonate", "groups")).toBe(true);
  }
});
