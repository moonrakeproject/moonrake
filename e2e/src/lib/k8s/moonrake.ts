import { custom } from "./client.ts";

const group = "moonrake.io";
const version = "v1alpha1";

export interface ServiceInstance {
  metadata: {
    name: string;
    namespace: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  spec: { service: string };
  status?: { phase?: string };
}

export interface Condition {
  type: string;
  status: string;
  reason?: string;
}

/** Creates a cluster-scoped Moonrake object, i.e. a Project. */
export async function createClusterObject(plural: string, body: object): Promise<void> {
  await custom().createClusterCustomObject({ group, version, plural, body });
}

export async function deleteClusterObject(plural: string, name: string): Promise<void> {
  await custom().deleteClusterCustomObject({ group, version, plural, name });
}

export async function getClusterObject<T>(plural: string, name: string): Promise<T> {
  return (await custom().getClusterCustomObject({ group, version, plural, name })) as T;
}

/** Creates a namespaced Moonrake object, e.g. a Service in a project namespace. */
export async function createObject(namespace: string, plural: string, body: object): Promise<void> {
  await custom().createNamespacedCustomObject({ group, version, namespace, plural, body });
}

export async function deleteObject(namespace: string, plural: string, name: string): Promise<void> {
  await custom().deleteNamespacedCustomObject({ group, version, namespace, plural, name });
}

/** The ServiceInstances of a project's Service in every environment. */
export async function instancesOf(project: string, service: string): Promise<ServiceInstance[]> {
  const list = (await custom().listClusterCustomObject({
    group,
    version,
    plural: "serviceinstances",
    labelSelector: `moonrake.io/project=${project},moonrake.io/service=${service}`,
  })) as { items: ServiceInstance[] };
  return list.items;
}
