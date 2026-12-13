import { custom } from "./client.ts";

const group = "moonrake.io";
const version = "v1alpha1";

export interface Instance {
  metadata: {
    name: string;
    namespace: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  spec: { component: string };
  status?: { phase?: string };
}

export interface Condition {
  type: string;
  status: string;
  reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

function parseInstance(raw: unknown): Instance {
  if (!isRecord(raw)) {
    throw new Error("Invalid Instance custom object");
  }
  const meta = isRecord(raw["metadata"]) ? raw["metadata"] : {};
  const spec = isRecord(raw["spec"]) ? raw["spec"] : {};
  const status = isRecord(raw["status"]) ? raw["status"] : undefined;
  const labels = readStringMap(meta["labels"]);
  const annotations = readStringMap(meta["annotations"]);

  return {
    metadata: {
      name: typeof meta["name"] === "string" ? meta["name"] : "",
      namespace: typeof meta["namespace"] === "string" ? meta["namespace"] : "",
      ...(labels ? { labels } : {}),
      ...(annotations ? { annotations } : {}),
    },
    spec: {
      component: typeof spec["component"] === "string" ? spec["component"] : "",
    },
    ...(status
      ? {
          status: {
            phase:
              typeof status["phase"] === "string" ? status["phase"] : undefined,
          },
        }
      : {}),
  };
}

/** Creates a cluster-scoped Moonrake object, i.e. a Project. */
export async function createClusterObject(
  plural: string,
  body: object,
): Promise<void> {
  await custom().createClusterCustomObject({ group, version, plural, body });
}

export async function deleteClusterObject(
  plural: string,
  name: string,
): Promise<void> {
  await custom().deleteClusterCustomObject({ group, version, plural, name });
}

export async function getClusterObject(
  plural: string,
  name: string,
): Promise<Record<string, unknown>> {
  const raw: unknown = await custom().getClusterCustomObject({
    group,
    version,
    plural,
    name,
  });
  if (!isRecord(raw)) {
    throw new Error(`Invalid cluster object ${plural}/${name}`);
  }
  return raw;
}

/** Creates a namespaced Moonrake object, e.g. a Component in a project namespace. */
export async function createObject(
  namespace: string,
  plural: string,
  body: object,
): Promise<void> {
  await custom().createNamespacedCustomObject({
    group,
    version,
    namespace,
    plural,
    body,
  });
}

export async function getObject(
  namespace: string,
  plural: string,
  name: string,
): Promise<Record<string, unknown> | null> {
  try {
    const raw: unknown = await custom().getNamespacedCustomObject({
      group,
      version,
      namespace,
      plural,
      name,
    });
    return isRecord(raw) ? raw : null;
  } catch {
    return null;
  }
}

export async function deleteObject(
  namespace: string,
  plural: string,
  name: string,
): Promise<void> {
  await custom().deleteNamespacedCustomObject({
    group,
    version,
    namespace,
    plural,
    name,
  });
}

/** The Instances of a project's Component in every environment. */
export async function instancesOf(
  project: string,
  component: string,
): Promise<Instance[]> {
  const raw: unknown = await custom().listClusterCustomObject({
    group,
    version,
    plural: "instances",
    labelSelector: `moonrake.io/project=${project},moonrake.io/component=${component}`,
  });
  if (!isRecord(raw) || !Array.isArray(raw["items"])) {
    return [];
  }
  return raw["items"].map((item) => parseInstance(item));
}
