import type { OutputSpec, WorkloadSpec } from "./define.js";
import type { SettingsSchema } from "./settings.js";

export type CoreResourceKind = "database" | "kv" | "object-storage";

export type DatabaseEngine = "postgres";

export interface DatabaseResourceSpec {
  readonly engine: DatabaseEngine;
  readonly version?: string;
  readonly database?: string;
  readonly username?: string;
  readonly storageSize?: string;
  readonly cpu?: string;
  readonly memory?: string;
  readonly maxConnections?: string | number;
  readonly sharedBuffers?: string;
}

export interface KVResourceSpec {
  readonly version?: string;
  readonly memoryMb?: string | number;
  readonly maxmemoryPolicy?: string;
  readonly persistence?: string;
  readonly storageSize?: string;
}

export interface ObjectStorageResourceSpec {
  readonly version?: string;
  readonly storageSize?: string;
  readonly region?: string;
  readonly publicDomain?: string;
  readonly port?: string | number;
  readonly volumeSizeLimitMb?: string | number;
}

export interface CoreResourceSpec {
  readonly kind: CoreResourceKind;
  readonly database?: DatabaseResourceSpec;
  readonly kv?: KVResourceSpec;
  readonly objectStorage?: ObjectStorageResourceSpec;
}

export interface ProvisionMetaArgs {
  readonly id?: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly settings?: SettingsSchema;
  readonly outputs?: Readonly<Record<string, OutputSpec>>;
}

export interface RuntimeLocalAssetSource {
  readonly kind: "file" | "dir";
  readonly path: string;
  readonly dest: string;
}

export interface RuntimeRemoteHelmAssetSource {
  readonly kind: "helm-remote";
  readonly chart: string;
  readonly repo?: string;
  readonly version: string;
  readonly dest: string;
}

export type RuntimeAssetSource =
  | RuntimeLocalAssetSource
  | RuntimeRemoteHelmAssetSource;

export const RUNTIME_OUTPUT_BRAND: unique symbol = Symbol(
  "moonrake.runtimeOutputRef",
);

export interface RuntimeOutputRef {
  readonly [RUNTIME_OUTPUT_BRAND]: true;
  readonly runtime: string;
  readonly ref: Readonly<Record<string, unknown>>;
  readonly description?: string;
  readonly sensitive?: boolean;
}

export interface CreateRuntimeOutputRefArgs {
  readonly runtime: string;
  readonly ref: Readonly<Record<string, unknown>>;
  readonly description?: string;
  readonly sensitive?: boolean;
}

export function createRuntimeOutputRef(
  args: CreateRuntimeOutputRefArgs,
): RuntimeOutputRef {
  return {
    [RUNTIME_OUTPUT_BRAND]: true,
    runtime: args.runtime,
    ref: args.ref,
    ...(args.description !== undefined
      ? { description: args.description }
      : {}),
    ...(args.sensitive !== undefined ? { sensitive: args.sensitive } : {}),
  };
}

export function isRuntimeOutputRef(value: unknown): value is RuntimeOutputRef {
  return (
    typeof value === "object" && value !== null && RUNTIME_OUTPUT_BRAND in value
  );
}

export interface WorkloadProvisionSpec extends ProvisionMetaArgs {
  readonly workload: WorkloadSpec;
}

export interface CoreResourceProvisionSpec extends ProvisionMetaArgs {
  readonly resource: CoreResourceSpec;
}

export interface RuntimeProvisionSpec extends ProvisionMetaArgs {
  readonly runtime: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly assets?: readonly RuntimeAssetSource[];
}

export type ProvisionSpec =
  | WorkloadProvisionSpec
  | CoreResourceProvisionSpec
  | RuntimeProvisionSpec;

export function isWorkloadProvision(
  spec: ProvisionSpec,
): spec is WorkloadProvisionSpec {
  return "workload" in spec && spec.workload !== undefined;
}

export function isCoreResourceProvision(
  spec: ProvisionSpec,
): spec is CoreResourceProvisionSpec {
  return "resource" in spec && spec.resource !== undefined;
}

export function isRuntimeProvision(
  spec: ProvisionSpec,
): spec is RuntimeProvisionSpec {
  return "runtime" in spec && "config" in spec;
}

export type WorkloadBuilderArgs = WorkloadSpec & ProvisionMetaArgs;

export function workload(args: WorkloadBuilderArgs): WorkloadProvisionSpec {
  const { id, displayName, description, settings, outputs, ...spec } = args;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(settings !== undefined ? { settings } : {}),
    ...(outputs !== undefined ? { outputs } : {}),
    workload: spec,
  };
}

export type DatabaseResourceArgs = DatabaseResourceSpec & ProvisionMetaArgs;

function database(args: DatabaseResourceArgs): CoreResourceProvisionSpec {
  const { id, displayName, description, settings, outputs, ...dbSpec } = args;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(settings !== undefined ? { settings } : {}),
    ...(outputs !== undefined ? { outputs } : {}),
    resource: {
      kind: "database",
      database: dbSpec,
    },
  };
}

export type KVResourceArgs = KVResourceSpec & ProvisionMetaArgs;

function kv(args: KVResourceArgs = {}): CoreResourceProvisionSpec {
  const { id, displayName, description, settings, outputs, ...kvSpec } = args;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(settings !== undefined ? { settings } : {}),
    ...(outputs !== undefined ? { outputs } : {}),
    resource: {
      kind: "kv",
      kv: kvSpec,
    },
  };
}

export type ObjectStorageResourceArgs = ObjectStorageResourceSpec &
  ProvisionMetaArgs;

function objectStorage(
  args: ObjectStorageResourceArgs = {},
): CoreResourceProvisionSpec {
  const { id, displayName, description, settings, outputs, ...objSpec } = args;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(settings !== undefined ? { settings } : {}),
    ...(outputs !== undefined ? { outputs } : {}),
    resource: {
      kind: "object-storage",
      objectStorage: objSpec,
    },
  };
}

export const resource = {
  database,
  kv,
  objectStorage,
};
