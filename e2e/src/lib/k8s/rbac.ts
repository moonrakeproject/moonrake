import {
  AuthorizationV1Api,
  RbacAuthorizationV1Api,
} from "@kubernetes/client-node";
import { expect } from "@playwright/test";

import { kubeconfig } from "./client.ts";

export type Role =
  | "moonrake-admin"
  | "moonrake-editor"
  | "moonrake-deployer"
  | "moonrake-viewer";

export interface Subject {
  user?: string;
  group?: string;
}

export interface AccessCheck {
  user: string;
  groups?: string[];
  verb: string;
  resource: string;
  group?: string;
  subresource?: string;
  namespace?: string;
}

function rbac(): RbacAuthorizationV1Api {
  return kubeconfig().makeApiClient(RbacAuthorizationV1Api);
}

/** Grants role to subject in namespace with a RoleBinding named name. */
export async function bind(
  namespace: string,
  name: string,
  role: Role,
  subject: Subject,
): Promise<void> {
  await rbac().createNamespacedRoleBinding({
    namespace,
    body: {
      metadata: { name },
      roleRef: {
        apiGroup: "rbac.authorization.k8s.io",
        kind: "ClusterRole",
        name: role,
      },
      subjects: [
        subject.user
          ? {
              kind: "User",
              apiGroup: "rbac.authorization.k8s.io",
              name: subject.user,
            }
          : {
              kind: "Group",
              apiGroup: "rbac.authorization.k8s.io",
              name: subject.group ?? "",
            },
      ],
    },
  });
}

export async function unbind(namespace: string, name: string): Promise<void> {
  await rbac().deleteNamespacedRoleBinding({ namespace, name });
}

export async function roleBinding(namespace: string, name: string) {
  return rbac().readNamespacedRoleBinding({ namespace, name });
}

export async function roleBindingExists(
  namespace: string,
  name: string,
): Promise<boolean> {
  try {
    await roleBinding(namespace, name);
    return true;
  } catch {
    return false;
  }
}

/** Asks Kubernetes RBAC whether a user may do something. */
export async function allowed(check: AccessCheck): Promise<boolean> {
  const api = kubeconfig().makeApiClient(AuthorizationV1Api);
  const review = await api.createSubjectAccessReview({
    body: {
      spec: {
        user: check.user,
        groups: check.groups,
        resourceAttributes: {
          verb: check.verb,
          group: check.group ?? "",
          resource: check.resource,
          subresource: check.subresource,
          namespace: check.namespace,
        },
      },
    },
  });
  return review.status?.allowed ?? false;
}

/** Waits until a namespace exists, e.g. one the operator creates. */
export async function waitForNamespace(name: string): Promise<void> {
  const { core } = await import("./client.ts");
  await expect
    .poll(
      async () => {
        try {
          const ns = await core().readNamespace({ name });
          return ns.status?.phase ?? "";
        } catch {
          return "";
        }
      },
      { timeout: 60_000 },
    )
    .toBe("Active");
}
