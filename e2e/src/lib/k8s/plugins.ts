import type {
  V1Deployment,
  V1NetworkPolicy,
  V1PersistentVolumeClaim,
  V1Pod,
  V1Role,
  V1RoleBinding,
  V1Secret,
  V1Service,
} from "@kubernetes/client-node";
import { expect } from "@playwright/test";

import { apps, core, custom, networking, rbacApi } from "./client.ts";

const group = "moonrake.io";
const version = "v1alpha1";

export const PLUGIN_NAMESPACE_PREFIX = "moonrake-plugin-";
export const PLUGIN_ISOLATION_NETPOL = "plugin-isolation";
export const PRE_MIGRATION_BACKUP_ANNOTATION =
  "moonrake.io/pre-migration-backup";

export interface PluginCrMetadata {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly annotations: Readonly<Record<string, string>>;
}

export interface PluginCrSpec {
  readonly ref: string;
  readonly enabled: boolean;
}

export interface PluginCrStatus {
  readonly phase: string;
  readonly version?: string;
  readonly resolvedDigest?: string;
  readonly backendEndpoint?: string;
}

export interface PluginCr {
  readonly metadata: PluginCrMetadata;
  readonly spec: PluginCrSpec;
  readonly status: PluginCrStatus;
}

export interface InstanceCr {
  readonly name: string;
  readonly namespace: string;
  readonly annotations: Readonly<Record<string, string>>;
  readonly schemaVersion?: number;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly phase?: string;
}

export interface ComponentCr {
  readonly name: string;
  readonly namespace: string;
  readonly annotations: Readonly<Record<string, string>>;
  readonly schemaVersion?: number;
  readonly settings: Readonly<Record<string, unknown>>;
}

export interface WaitForPluginPhaseArgs {
  name: string;
  phase: string;
  timeoutMs?: number;
}

export interface ScalePluginBackendArgs {
  plugin: string;
  replicas: number;
  timeoutMs?: number;
}

export interface PatchPluginRefArgs {
  name: string;
  ref: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function readBoolean(
  record: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function readNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function readStringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(value)) {
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

function parsePluginCr(raw: unknown): PluginCr {
  if (!isRecord(raw)) {
    throw new Error("Invalid Plugin custom resource response");
  }
  const meta = isRecord(raw["metadata"]) ? raw["metadata"] : {};
  const spec = isRecord(raw["spec"]) ? raw["spec"] : {};
  const status = isRecord(raw["status"]) ? raw["status"] : {};

  return {
    metadata: {
      name: readString(meta, "name") ?? "",
      labels: readStringMap(meta["labels"]),
      annotations: readStringMap(meta["annotations"]),
    },
    spec: {
      ref: readString(spec, "ref") ?? "",
      enabled: readBoolean(spec, "enabled") ?? true,
    },
    status: {
      phase: readString(status, "phase") ?? "Pending",
      version: readString(status, "version"),
      resolvedDigest: readString(status, "resolvedDigest"),
      backendEndpoint: readString(status, "backendEndpoint"),
    },
  };
}

function parseInstanceCr(raw: unknown): InstanceCr {
  if (!isRecord(raw)) {
    throw new Error("Invalid Instance custom resource response");
  }
  const meta = isRecord(raw["metadata"]) ? raw["metadata"] : {};
  const spec = isRecord(raw["spec"]) ? raw["spec"] : {};
  const status = isRecord(raw["status"]) ? raw["status"] : {};
  const rawSettings = isRecord(spec["settings"]) ? spec["settings"] : {};

  return {
    name: readString(meta, "name") ?? "",
    namespace: readString(meta, "namespace") ?? "",
    annotations: readStringMap(meta["annotations"]),
    schemaVersion: readNumber(spec, "schemaVersion"),
    settings: rawSettings,
    phase: readString(status, "phase"),
  };
}

function parseComponentCr(raw: unknown): ComponentCr {
  if (!isRecord(raw)) {
    throw new Error("Invalid Component custom resource response");
  }
  const meta = isRecord(raw["metadata"]) ? raw["metadata"] : {};
  const spec = isRecord(raw["spec"]) ? raw["spec"] : {};
  const rawSettings = isRecord(spec["settings"]) ? spec["settings"] : {};

  return {
    name: readString(meta, "name") ?? "",
    namespace: readString(meta, "namespace") ?? "",
    annotations: readStringMap(meta["annotations"]),
    schemaVersion: readNumber(spec, "schemaVersion"),
    settings: rawSettings,
  };
}

export function pluginNamespace(name: string): string {
  return `${PLUGIN_NAMESPACE_PREFIX}${name}`;
}

export async function getPlugin(name: string): Promise<PluginCr> {
  const raw: unknown = await custom().getClusterCustomObject({
    group,
    version,
    plural: "plugins",
    name,
  });
  return parsePluginCr(raw);
}

export async function pluginExists(name: string): Promise<boolean> {
  try {
    await getPlugin(name);
    return true;
  } catch {
    return false;
  }
}

export async function waitForPluginPhase(
  args: WaitForPluginPhaseArgs,
): Promise<PluginCr> {
  const timeout = args.timeoutMs ?? 120_000;
  await expect
    .poll(
      async () => {
        try {
          const plugin = await getPlugin(args.name);
          return plugin.status.phase;
        } catch {
          return "";
        }
      },
      { timeout, intervals: [1_000, 2_000, 3_000] },
    )
    .toBe(args.phase);
  return getPlugin(args.name);
}

/** Updates a Plugin CR spec.ref directly without changing approvedPermissions. */
export async function patchPluginRef(args: PatchPluginRefArgs): Promise<void> {
  const raw: unknown = await custom().getClusterCustomObject({
    group,
    version,
    plural: "plugins",
    name: args.name,
  });
  if (!isRecord(raw)) {
    throw new Error(`Plugin "${args.name}" returned invalid object`);
  }
  const spec = isRecord(raw["spec"]) ? { ...raw["spec"] } : {};
  spec["ref"] = args.ref;
  await custom().replaceClusterCustomObject({
    group,
    version,
    plural: "plugins",
    name: args.name,
    body: {
      ...raw,
      spec,
    },
  });
}

export async function namespaceExists(name: string): Promise<boolean> {
  try {
    await core().readNamespace({ name });
    return true;
  } catch {
    return false;
  }
}

export async function waitForNamespaceDeleted(
  name: string,
  timeoutMs = 90_000,
): Promise<void> {
  await expect
    .poll(() => namespaceExists(name), {
      timeout: timeoutMs,
      intervals: [1_000, 2_000, 3_000],
    })
    .toBe(false);
}

export async function getIsolationNetworkPolicy(
  pluginName: string,
): Promise<V1NetworkPolicy | null> {
  try {
    return await networking().readNamespacedNetworkPolicy({
      namespace: pluginNamespace(pluginName),
      name: PLUGIN_ISOLATION_NETPOL,
    });
  } catch {
    return null;
  }
}

export async function listPluginRoles(
  namespace: string,
  pluginName: string,
): Promise<V1Role[]> {
  const list = await rbacApi().listNamespacedRole({
    namespace,
    labelSelector: `moonrake.io/plugin=${pluginName}`,
  });
  return list.items;
}

export async function listPluginRoleBindings(
  namespace: string,
  pluginName: string,
): Promise<V1RoleBinding[]> {
  const list = await rbacApi().listNamespacedRoleBinding({
    namespace,
    labelSelector: `moonrake.io/plugin=${pluginName}`,
  });
  return list.items;
}

export async function listActionGrantRoles(
  namespace: string,
): Promise<V1Role[]> {
  const list = await rbacApi().listNamespacedRole({
    namespace,
    labelSelector: "moonrake.io/action-grant=true",
  });
  return list.items;
}

export async function listBackendDeployments(
  pluginName: string,
): Promise<V1Deployment[]> {
  const list = await apps().listNamespacedDeployment({
    namespace: pluginNamespace(pluginName),
  });
  return list.items;
}

export async function listBackendServices(
  pluginName: string,
): Promise<V1Service[]> {
  const list = await core().listNamespacedService({
    namespace: pluginNamespace(pluginName),
  });
  return list.items;
}

export async function scaleBackend(
  args: ScalePluginBackendArgs,
): Promise<string[]> {
  const ns = pluginNamespace(args.plugin);
  const deployments = await listBackendDeployments(args.plugin);
  const scaledNames: string[] = [];

  for (const dep of deployments) {
    const depName = dep.metadata?.name;
    if (!depName) continue;
    const scale = await apps().readNamespacedDeploymentScale({
      namespace: ns,
      name: depName,
    });
    await apps().replaceNamespacedDeploymentScale({
      namespace: ns,
      name: depName,
      body: {
        ...scale,
        spec: {
          ...scale.spec,
          replicas: args.replicas,
        },
      },
    });
    scaledNames.push(depName);
  }

  const timeout = args.timeoutMs ?? 90_000;
  for (const depName of scaledNames) {
    await expect
      .poll(
        async () => {
          const current = await apps().readNamespacedDeployment({
            namespace: ns,
            name: depName,
          });
          return current.status?.readyReplicas ?? 0;
        },
        { timeout, intervals: [1_000, 2_000] },
      )
      .toBe(args.replicas);
  }

  return scaledNames;
}

export async function getInstance(
  namespace: string,
  name: string,
): Promise<InstanceCr> {
  const raw: unknown = await custom().getNamespacedCustomObject({
    group,
    version,
    namespace,
    plural: "instances",
    name,
  });
  return parseInstanceCr(raw);
}

export async function getComponent(
  namespace: string,
  name: string,
): Promise<ComponentCr> {
  const raw: unknown = await custom().getNamespacedCustomObject({
    group,
    version,
    namespace,
    plural: "components",
    name,
  });
  return parseComponentCr(raw);
}

export async function listWorkloadPods(
  namespace: string,
  component?: string,
): Promise<V1Pod[]> {
  const list = await core().listNamespacedPod({
    namespace,
    ...(component
      ? { labelSelector: `moonrake.io/component=${component}` }
      : {}),
  });
  return list.items;
}

export async function listPvcs(
  namespace: string,
): Promise<V1PersistentVolumeClaim[]> {
  const list = await core().listNamespacedPersistentVolumeClaim({ namespace });
  return list.items;
}

export async function listSecrets(namespace: string): Promise<V1Secret[]> {
  const list = await core().listNamespacedSecret({ namespace });
  return list.items;
}
