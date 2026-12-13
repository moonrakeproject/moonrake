import { createRequire } from "node:module";
import * as net from "node:net";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { JsonObject, JsonValue } from "@bufbuild/protobuf";
import {
  Code,
  ConnectError,
  createClient as createConnectClient,
} from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import {
  type ActionActorInfo,
  type ActionHandlerContext,
  type ActionRole,
  type ActionTree,
  type AnyActionProcedure,
  type AnyPluginDefinition,
  createRequireOutput,
  formatServiceHost,
  isActionProcedure,
  normalizeOutputsRecord,
  type OutputDefinition,
  type PluginCapability,
  PluginError,
  type PluginErrorCode,
  type ResolvedAction,
  type ResolvedComponent,
  type StreamActionEvent,
  toActionId,
} from "./define.js";
import { type PluginManifest, serializeManifest } from "./manifest.js";
import { createCanProxy, type PanelComponentSummary } from "./panels.js";
import {
  createDisabledPlatformClient,
  createHttpPlatformClient,
  type PlatformComponentStatus,
  type PlatformJobInfo,
  type PlatformRevisionSummary,
  type PluginPlatformClient,
  type RunPlatformJobArgs,
} from "./platform.js";
import { PluginService } from "./proto.js";
import {
  isCoreResourceProvision,
  isRuntimeProvision,
  isWorkloadProvision,
  type ProvisionSpec,
} from "./provision.js";
import { createPluginServer, PLUGIN_TOKEN_HEADER } from "./server.js";
import {
  compileSettingsSchema,
  formatStandardIssues,
  isStandardSchema,
  type JsonSchemaObject,
  type SettingsSchema,
} from "./settings.js";
import {
  type RenderedProbe,
  type RenderedWorkload,
  renderComponentWorkload,
} from "./workload_render.js";

export type {
  RenderedFile,
  RenderedPort,
  RenderedProbe,
  RenderedResources,
  RenderedRoute,
  RenderedVolume,
  RenderedWorkload,
} from "./workload_render.js";
export { evalWhen, renderTemplate } from "./workload_render.js";

// ============================================================================
// Role & capability helpers
// ============================================================================

export type TestRole = ActionRole | "none";

const ROLE_LEVEL: Readonly<Record<TestRole, number>> = {
  none: 0,
  viewer: 1,
  deployer: 2,
  editor: 3,
  admin: 4,
};

const CONNECT_TO_PLUGIN_ERROR_CODE: Readonly<
  Partial<Record<Code, PluginErrorCode>>
> = {
  [Code.InvalidArgument]: "BAD_REQUEST",
  [Code.Unauthenticated]: "UNAUTHORIZED",
  [Code.PermissionDenied]: "FORBIDDEN",
  [Code.NotFound]: "NOT_FOUND",
  [Code.AlreadyExists]: "CONFLICT",
  [Code.FailedPrecondition]: "PRECONDITION_FAILED",
  [Code.Unavailable]: "UNAVAILABLE",
  [Code.Internal]: "INTERNAL",
};

function unwrapConnectError(err: unknown): unknown {
  if (err instanceof ConnectError) {
    const mapped = CONNECT_TO_PLUGIN_ERROR_CODE[err.code] ?? "INTERNAL";
    return new PluginError(mapped, err.rawMessage || err.message, {
      cause: err,
    });
  }
  return err;
}

function createCapabilityGuardedPlatform(
  plugin: AnyPluginDefinition,
  inner: PluginPlatformClient,
): PluginPlatformClient {
  const caps = new Set<PluginCapability>(plugin.capabilities);

  const requireCap = (cap: PluginCapability): void => {
    if (!caps.has(cap)) {
      throw new PluginError(
        "FORBIDDEN",
        `Plugin "${plugin.name}" does not declare the "${cap}" capability`,
      );
    }
  };

  return {
    component: {
      async status() {
        requireCap("component:read");
        return await inner.component.status();
      },
      async revisions() {
        requireCap("component:read");
        return await inner.component.revisions();
      },
      async updateSettings(patch) {
        requireCap("component:write");
        return await inner.component.updateSettings(patch);
      },
      async rollback(revision) {
        requireCap("component:write");
        return await inner.component.rollback(revision);
      },
    },
    jobs: {
      async run(args) {
        requireCap("jobs:run");
        return await inner.jobs.run(args);
      },
      async list() {
        requireCap("jobs:run");
        return await inner.jobs.list();
      },
    },
  };
}

// ============================================================================
// In-memory platform simulation
// ============================================================================

export interface CreateMemoryPlatformArgs {
  readonly status?: Partial<PlatformComponentStatus>;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly revisions?: readonly PlatformRevisionSummary[];
  readonly jobs?: readonly PlatformJobInfo[];
  readonly onJobRun?: (
    args: RunPlatformJobArgs,
  ) => PlatformJobInfo | Promise<PlatformJobInfo>;
}

export interface MemoryPlatform extends PluginPlatformClient {
  readonly getSettings: () => Readonly<Record<string, unknown>>;
  readonly getRanJobs: () => readonly RunPlatformJobArgs[];
  readonly setStatus: (patch: Partial<PlatformComponentStatus>) => void;
  readonly setJobs: (jobs: readonly PlatformJobInfo[]) => void;
}

export function createMemoryPlatform(
  initial?: CreateMemoryPlatformArgs,
): MemoryPlatform {
  const revisions: PlatformRevisionSummary[] = initial?.revisions
    ? initial.revisions.map((rev) => ({
        ...rev,
        settings: { ...rev.settings },
      }))
    : [];

  const lastSeededRev = revisions[revisions.length - 1];
  let currentSettings: Record<string, unknown> = {
    ...(initial?.settings ?? lastSeededRev?.settings ?? {}),
  };

  const initialRevision =
    initial?.status?.revision ?? lastSeededRev?.revision ?? 1;
  const initialImage =
    initial?.status?.image ??
    lastSeededRev?.image ??
    (typeof currentSettings.image === "string"
      ? currentSettings.image
      : "app:1.0.0");

  if (revisions.length === 0) {
    revisions.push({
      revision: initialRevision,
      image: initialImage,
      settings: { ...currentSettings },
      createdAt: new Date().toISOString(),
    });
  }

  let currentStatus: PlatformComponentStatus = {
    revision: initialRevision,
    image: initialImage,
    desiredReplicas: initial?.status?.desiredReplicas ?? 1,
    readyReplicas: initial?.status?.readyReplicas ?? 1,
    availableReplicas: initial?.status?.availableReplicas ?? 1,
    updatedReplicas: initial?.status?.updatedReplicas ?? 1,
    pods: initial?.status?.pods
      ? initial.status.pods.map((pod) => ({ ...pod }))
      : [],
  };

  let jobs: PlatformJobInfo[] = initial?.jobs
    ? initial.jobs.map((job) => ({ ...job, labels: { ...job.labels } }))
    : [];
  const ranJobs: RunPlatformJobArgs[] = [];
  let jobSeq = 0;

  const nextRevisionNumber = (): number => {
    let maxRev = currentStatus.revision;
    for (const rev of revisions) {
      if (rev.revision > maxRev) {
        maxRev = rev.revision;
      }
    }
    return maxRev + 1;
  };

  return {
    component: {
      async status(): Promise<PlatformComponentStatus> {
        return {
          ...currentStatus,
          pods: currentStatus.pods.map((pod) => ({ ...pod })),
        };
      },

      async revisions(): Promise<readonly PlatformRevisionSummary[]> {
        return revisions.map((rev) => ({
          ...rev,
          settings: { ...rev.settings },
        }));
      },

      async updateSettings(
        patch: Readonly<Record<string, unknown>>,
      ): Promise<void> {
        const nextSettings: Record<string, unknown> = { ...currentSettings };
        for (const [key, value] of Object.entries(patch)) {
          if (value === undefined) {
            delete nextSettings[key];
          } else {
            nextSettings[key] = value;
          }
        }
        currentSettings = nextSettings;
        const nextRev = nextRevisionNumber();
        const nextImage =
          typeof nextSettings.image === "string"
            ? nextSettings.image
            : currentStatus.image;
        revisions.push({
          revision: nextRev,
          image: nextImage,
          settings: { ...currentSettings },
          createdAt: new Date().toISOString(),
        });
        currentStatus = {
          ...currentStatus,
          revision: nextRev,
          image: nextImage,
        };
      },

      async rollback(revision: number): Promise<PlatformRevisionSummary> {
        const target = revisions.find((rev) => rev.revision === revision);
        if (target === undefined) {
          throw new PluginError("NOT_FOUND", `Revision ${revision} not found`);
        }
        const nextRev = nextRevisionNumber();
        currentSettings = { ...target.settings };
        const created: PlatformRevisionSummary = {
          revision: nextRev,
          image: target.image,
          settings: { ...target.settings },
          createdAt: new Date().toISOString(),
        };
        revisions.push(created);
        currentStatus = {
          ...currentStatus,
          revision: nextRev,
          image: target.image,
        };
        return {
          ...created,
          settings: { ...created.settings },
        };
      },
    },

    jobs: {
      async run(args: RunPlatformJobArgs): Promise<PlatformJobInfo> {
        ranJobs.push({
          ...args,
          ...(args.command ? { command: [...args.command] } : {}),
          ...(args.args ? { args: [...args.args] } : {}),
          ...(args.env ? { env: { ...args.env } } : {}),
          ...(args.secretEnv ? { secretEnv: { ...args.secretEnv } } : {}),
          ...(args.labels ? { labels: { ...args.labels } } : {}),
        });
        if (initial?.onJobRun !== undefined) {
          const custom = await initial.onJobRun(args);
          const copy: PlatformJobInfo = {
            ...custom,
            labels: { ...custom.labels },
          };
          jobs.push(copy);
          return copy;
        }
        jobSeq += 1;
        const name = args.name?.trim() || `job-${jobSeq}`;
        const info: PlatformJobInfo = {
          name,
          phase: "Pending",
          jobName: name,
          labels: { ...(args.labels ?? {}) },
          createdAt: new Date().toISOString(),
          active: 1,
          succeeded: 0,
          failed: 0,
        };
        jobs.push(info);
        return {
          ...info,
          labels: { ...info.labels },
        };
      },

      async list(): Promise<readonly PlatformJobInfo[]> {
        return jobs.map((job) => ({
          ...job,
          labels: { ...job.labels },
        }));
      },
    },

    getSettings(): Readonly<Record<string, unknown>> {
      return { ...currentSettings };
    },

    getRanJobs(): readonly RunPlatformJobArgs[] {
      return [...ranJobs];
    },

    setStatus(patch: Partial<PlatformComponentStatus>): void {
      currentStatus = {
        ...currentStatus,
        ...patch,
        pods: patch.pods
          ? patch.pods.map((pod) => ({ ...pod }))
          : currentStatus.pods,
      };
    },

    setJobs(nextJobs: readonly PlatformJobInfo[]): void {
      jobs = nextJobs.map((job) => ({
        ...job,
        labels: { ...job.labels },
      }));
    },
  };
}

// ============================================================================
// Low-level caller & test server primitives
// ============================================================================

export interface TestActionContextOverrides {
  readonly project?: string;
  readonly environment?: string;
  readonly namespace?: string;
  readonly component?: string;
  readonly componentType?: string;
  readonly actor?: ActionActorInfo;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly variables?: Readonly<Record<string, string>>;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly platform?: PluginPlatformClient;
  readonly platformUrl?: string;
  readonly platformToken?: string;
  readonly signal?: AbortSignal;
}

type IsOptionalInput<TInput> = [TInput] extends [undefined]
  ? true
  : undefined extends TInput
    ? true
    : Record<string, never> extends TInput
      ? true
      : false;

type ProcedureCaller<TProc> = TProc extends {
  readonly _types?: {
    readonly kind: infer TKind;
    readonly input: infer TInput;
    readonly output: infer TOutput;
  };
}
  ? TKind extends "stream"
    ? IsOptionalInput<TInput> extends true
      ? (input?: TInput) => AsyncIterable<StreamActionEvent<TOutput>>
      : (input: TInput) => AsyncIterable<StreamActionEvent<TOutput>>
    : IsOptionalInput<TInput> extends true
      ? (input?: TInput) => Promise<TOutput>
      : (input: TInput) => Promise<TOutput>
  : never;

export type TestCaller<TActions> = {
  readonly [K in keyof TActions]: TActions[K] extends AnyActionProcedure
    ? ProcedureCaller<TActions[K]>
    : TActions[K] extends ActionTree
      ? TestCaller<TActions[K]>
      : never;
};

export type ActionPath<TActions, Prefix extends string = ""> = {
  [K in Extract<keyof TActions, string>]: TActions[K] extends AnyActionProcedure
    ? Prefix extends ""
      ? K
      : `${Prefix}.${K}`
    : TActions[K] extends ActionTree
      ? ActionPath<TActions[K], Prefix extends "" ? K : `${Prefix}.${K}`>
      : never;
}[Extract<keyof TActions, string>];

export interface CreateTestServerArgs {
  readonly token?: string;
  readonly pluginApiVersion?: string;
  readonly context?: TestActionContextOverrides;
  readonly platform?: PluginPlatformClient;
}

export interface TestServer<TPlugin extends AnyPluginDefinition> {
  readonly url: string;
  readonly port: number;
  readonly caller: TestCaller<TPlugin["actions"]>;
  readonly close: () => Promise<void>;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
}

function buildActionContext(
  plugin: AnyPluginDefinition,
  overrides?: TestActionContextOverrides,
): ActionHandlerContext {
  const defaultComponentType =
    plugin.resolvedComponents[0]?.id ?? "test-component-type";
  const project = overrides?.project ?? "test-project";
  const environment = overrides?.environment ?? "test";
  const namespace = overrides?.namespace ?? `${project}-${environment}`;
  const component = overrides?.component ?? "test-component";
  const outputs: Readonly<Record<string, string>> = {
    ...(overrides?.outputs ?? {}),
  };
  const signal = overrides?.signal ?? new AbortController().signal;
  const platformUrl = overrides?.platformUrl?.trim() ?? "";
  const platformToken = overrides?.platformToken?.trim() ?? "";
  const platform =
    overrides?.platform ??
    (platformUrl.length > 0 && platformToken.length > 0
      ? createHttpPlatformClient({
          baseUrl: platformUrl,
          token: platformToken,
          signal,
        })
      : createDisabledPlatformClient());

  return {
    project,
    environment,
    namespace,
    component,
    componentType: overrides?.componentType ?? defaultComponentType,
    serviceHost: formatServiceHost(component, namespace),
    actor: overrides?.actor ?? { user: "test-user", groups: [] },
    settings: { ...(overrides?.settings ?? {}) },
    variables: { ...(overrides?.variables ?? {}) },
    outputs,
    requireOutput: createRequireOutput(outputs),
    platform,
    signal,
  };
}

function buildInProcessCallerNode(
  tree: ActionTree,
  actionsById: ReadonlyMap<string, ResolvedAction>,
  prefix: readonly string[],
  ctx: ActionHandlerContext,
  allowedActions?: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(tree)) {
    const nextPath = [...prefix, key];
    if (isActionProcedure(entry)) {
      const actionId = toActionId(nextPath);
      const resolved = actionsById.get(actionId);
      if (resolved === undefined) {
        throw new Error(`Resolved action "${actionId}" not found`);
      }
      const assertAllowed = (): void => {
        if (allowedActions !== undefined && !allowedActions.has(actionId)) {
          throw new PluginError(
            "FORBIDDEN",
            `Action "${nextPath.join(".")}" requires role "${resolved.role}"`,
          );
        }
      };
      if (resolved.streaming) {
        out[key] = (input?: unknown) => {
          assertAllowed();
          if (resolved.executeStream === undefined) {
            throw new Error(`Streaming action "${actionId}" has no executor`);
          }
          return resolved.executeStream(ctx, input);
        };
      } else {
        out[key] = async (input?: unknown) => {
          assertAllowed();
          if (resolved.execute === undefined) {
            throw new Error(`Action "${actionId}" has no executor`);
          }
          return await resolved.execute(ctx, input);
        };
      }
    } else if (typeof entry === "object" && entry !== null) {
      out[key] = buildInProcessCallerNode(
        entry,
        actionsById,
        nextPath,
        ctx,
        allowedActions,
      );
    }
  }
  return out;
}

export function createTestCaller<TPlugin extends AnyPluginDefinition>(
  plugin: TPlugin,
  ctxOverrides?: TestActionContextOverrides,
): TestCaller<TPlugin["actions"]>;
export function createTestCaller(
  plugin: AnyPluginDefinition,
  ctxOverrides?: TestActionContextOverrides,
): unknown {
  const actionsById = new Map<string, ResolvedAction>();
  for (const action of plugin.resolvedActions) {
    actionsById.set(action.id, action);
  }
  const ctx = buildActionContext(plugin, ctxOverrides);
  return buildInProcessCallerNode(plugin.actions, actionsById, [], ctx);
}

function toJsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }
  if (typeof value === "object") {
    const obj: JsonObject = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        obj[k] = toJsonValue(v);
      }
    }
    return obj;
  }
  return String(value);
}

function toJsonObject(record: Readonly<Record<string, unknown>>): JsonObject {
  const obj: JsonObject = {};
  for (const [k, v] of Object.entries(record)) {
    if (v !== undefined) {
      obj[k] = toJsonValue(v);
    }
  }
  return obj;
}

interface ProtoActionContextPayload {
  readonly project: string;
  readonly environment: string;
  readonly namespace: string;
  readonly component: string;
  readonly componentType: string;
  readonly actor: { readonly user: string; readonly groups: string[] };
  readonly settings: JsonObject;
  readonly variables: Record<string, string>;
  readonly outputs: Record<string, string>;
  readonly platformUrl: string;
  readonly platformToken: string;
}

function buildRpcCallerNode(
  tree: ActionTree,
  actionsById: ReadonlyMap<string, ResolvedAction>,
  prefix: readonly string[],
  rpcClient: ReturnType<typeof createConnectClient<typeof PluginService>>,
  protoContext: ProtoActionContextPayload,
  headers: Record<string, string> | undefined,
  opts?: {
    readonly allowedActions?: ReadonlySet<string>;
    readonly unwrapErrors?: boolean;
  },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(tree)) {
    const nextPath = [...prefix, key];
    if (isActionProcedure(entry)) {
      const actionId = toActionId(nextPath);
      const resolved = actionsById.get(actionId);
      if (resolved === undefined) {
        throw new Error(`Resolved action "${actionId}" not found`);
      }
      const assertAllowed = (): void => {
        if (
          opts?.allowedActions !== undefined &&
          !opts.allowedActions.has(actionId)
        ) {
          throw new PluginError(
            "FORBIDDEN",
            `Action "${nextPath.join(".")}" requires role "${resolved.role}"`,
          );
        }
      };
      if (resolved.streaming) {
        out[key] = (
          input?: unknown,
        ): AsyncIterable<StreamActionEvent<unknown>> => {
          assertAllowed();
          const stream = rpcClient.streamAction(
            {
              action: actionId,
              context: protoContext,
              payloadJson: input === undefined ? "" : JSON.stringify(input),
            },
            headers !== undefined ? { headers } : undefined,
          );
          return {
            async *[Symbol.asyncIterator]() {
              try {
                for await (const msg of stream) {
                  const event: StreamActionEvent<unknown> = {
                    event: msg.event,
                    ...(msg.dataJson.length > 0
                      ? { data: JSON.parse(msg.dataJson) }
                      : {}),
                    ...(msg.binaryChunk.length > 0
                      ? { binaryChunk: msg.binaryChunk }
                      : {}),
                  };
                  yield event;
                }
              } catch (err) {
                throw opts?.unwrapErrors ? unwrapConnectError(err) : err;
              }
            },
          };
        };
      } else {
        out[key] = async (input?: unknown): Promise<unknown> => {
          assertAllowed();
          try {
            const res = await rpcClient.invokeAction(
              {
                action: actionId,
                context: protoContext,
                payloadJson: input === undefined ? "" : JSON.stringify(input),
              },
              headers !== undefined ? { headers } : undefined,
            );
            return res.resultJson.length > 0
              ? JSON.parse(res.resultJson)
              : undefined;
          } catch (err) {
            throw opts?.unwrapErrors ? unwrapConnectError(err) : err;
          }
        };
      }
    } else if (typeof entry === "object" && entry !== null) {
      out[key] = buildRpcCallerNode(
        entry,
        actionsById,
        nextPath,
        rpcClient,
        protoContext,
        headers,
        opts,
      );
    }
  }
  return out;
}

export async function createTestServer<TPlugin extends AnyPluginDefinition>(
  plugin: TPlugin,
  opts?: CreateTestServerArgs,
): Promise<TestServer<TPlugin>>;
export async function createTestServer(
  plugin: AnyPluginDefinition,
  opts?: CreateTestServerArgs,
): Promise<unknown> {
  const platformOverride = opts?.platform ?? opts?.context?.platform;
  const server = createPluginServer({
    plugin,
    token: opts?.token,
    pluginApiVersion: opts?.pluginApiVersion,
    ...(platformOverride !== undefined ? { platformOverride } : {}),
  });

  const addr = await server.listen(0, "127.0.0.1");
  const transport = createConnectTransport({
    baseUrl: addr.url,
    httpVersion: "1.1",
  });
  const rpcClient = createConnectClient(PluginService, transport);

  const actionsById = new Map<string, ResolvedAction>();
  for (const action of plugin.resolvedActions) {
    actionsById.set(action.id, action);
  }

  const ctx = buildActionContext(plugin, opts?.context);
  const protoContext: ProtoActionContextPayload = {
    project: ctx.project,
    environment: ctx.environment,
    namespace: ctx.namespace,
    component: ctx.component,
    componentType: ctx.componentType,
    actor: {
      user: ctx.actor.user,
      groups: [...ctx.actor.groups],
    },
    settings: toJsonObject(ctx.settings),
    variables: { ...ctx.variables },
    outputs: { ...ctx.outputs },
    platformUrl: opts?.context?.platformUrl ?? "",
    platformToken: opts?.context?.platformToken ?? "",
  };

  const headers =
    opts?.token !== undefined
      ? { [PLUGIN_TOKEN_HEADER]: opts.token }
      : undefined;

  const caller = buildRpcCallerNode(
    plugin.actions,
    actionsById,
    [],
    rpcClient,
    protoContext,
    headers,
  );

  const close = async (): Promise<void> => {
    await server.close();
  };

  return {
    url: addr.url,
    port: addr.port,
    caller,
    close,
    [Symbol.asyncDispose]: close,
  };
}

// ============================================================================
// High-level `testPlugin(plugin)` harness
// ============================================================================

type ComponentKey<TPlugin extends AnyPluginDefinition> = Extract<
  keyof TPlugin["components"],
  string
>;

type ComponentSettingsOf<TComp> = TComp extends {
  readonly _types?: { readonly settings: infer TSettings };
}
  ? TSettings
  : Record<string, unknown>;

type ComponentOutputsOf<TComp> = TComp extends {
  readonly _types?: { readonly outputs: infer TOutputs };
}
  ? Readonly<TOutputs>
  : Readonly<Record<string, string>>;

export interface StartComponentArgs {
  readonly image?: string;
  readonly command?: readonly string[];
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly ready?: RenderedProbe;
  readonly startupTimeoutMs?: number;
  readonly token?: string;
}

export interface TestComponentOverrides<
  TPlugin extends AnyPluginDefinition,
  TSettings,
> {
  readonly role?: TestRole;
  readonly allow?: readonly ActionPath<TPlugin["actions"]>[];
  readonly actor?: ActionActorInfo;
  readonly project?: string;
  readonly environment?: string;
  readonly namespace?: string;
  readonly component?: string;
  readonly provider?: string;
  readonly settings?: Partial<TSettings> | Readonly<Record<string, unknown>>;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly variables?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly platform?: MemoryPlatform | CreateMemoryPlatformArgs;
  readonly signal?: AbortSignal;
}

export interface LiveContainerHandle {
  readonly host: string;
  readonly port: (nameOrPort: string | number) => number;
  readonly exec: (
    command: readonly string[],
  ) => Promise<{ readonly exitCode: number; readonly output: string }>;
}

export interface TestComponentHandle<
  TPlugin extends AnyPluginDefinition,
  TKey extends ComponentKey<TPlugin>,
> {
  readonly settings: Readonly<ComponentSettingsOf<TPlugin["components"][TKey]>>;
  readonly workload: RenderedWorkload;
  readonly outputs: ComponentOutputsOf<TPlugin["components"][TKey]>;
  readonly secrets: Readonly<Record<string, string>>;
  readonly platform: MemoryPlatform;
  readonly actions: TestCaller<TPlugin["actions"]>;
  readonly visiblePanels: () => readonly string[];
  readonly with: (
    overrides: TestComponentOverrides<
      TPlugin,
      ComponentSettingsOf<TPlugin["components"][TKey]>
    >,
  ) => TestComponentHandle<TPlugin, TKey>;
  readonly start: (
    opts?: StartComponentArgs,
  ) => Promise<LiveTestComponentHandle<TPlugin, TKey>>;
}

export interface LiveTestComponentHandle<
  TPlugin extends AnyPluginDefinition,
  TKey extends ComponentKey<TPlugin>,
> {
  readonly settings: Readonly<ComponentSettingsOf<TPlugin["components"][TKey]>>;
  readonly workload: RenderedWorkload;
  readonly outputs: ComponentOutputsOf<TPlugin["components"][TKey]>;
  readonly secrets: Readonly<Record<string, string>>;
  readonly platform: MemoryPlatform;
  readonly actions: TestCaller<TPlugin["actions"]>;
  readonly container: LiveContainerHandle;
  readonly serverUrl: string;
  readonly visiblePanels: () => readonly string[];
  readonly with: (
    overrides: TestComponentOverrides<
      TPlugin,
      ComponentSettingsOf<TPlugin["components"][TKey]>
    >,
  ) => LiveTestComponentHandle<TPlugin, TKey>;
  readonly close: () => Promise<void>;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
}

export interface ValidatePluginArgs<TPlugin extends AnyPluginDefinition> {
  readonly settings?: {
    readonly [K in ComponentKey<TPlugin>]?: Partial<
      ComponentSettingsOf<TPlugin["components"][K]>
    >;
  };
  readonly uiEntry?: string;
}

export interface PluginTestHarness<TPlugin extends AnyPluginDefinition> {
  readonly validate: (opts?: ValidatePluginArgs<TPlugin>) => PluginManifest;
  readonly component: <TKey extends ComponentKey<TPlugin>>(
    name: TKey,
    settings?: Partial<ComponentSettingsOf<TPlugin["components"][TKey]>>,
  ) => TestComponentHandle<TPlugin, TKey>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMemoryPlatform(value: unknown): value is MemoryPlatform {
  return (
    isRecord(value) &&
    typeof value["getSettings"] === "function" &&
    typeof value["getRanJobs"] === "function" &&
    isRecord(value["component"]) &&
    isRecord(value["jobs"])
  );
}

function parseSettingsWithSchema(
  schema: SettingsSchema,
  jsonSchema: JsonSchemaObject,
  label: string,
  input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  if (isStandardSchema(schema)) {
    const result = schema["~standard"].validate(input);
    if (result instanceof Promise) {
      throw new Error(
        `Component "${label}" uses an async settings schema, which is not supported synchronously`,
      );
    }
    if (result.issues !== undefined) {
      throw new Error(
        `Invalid settings for component "${label}": ${formatStandardIssues(result.issues)}`,
      );
    }
    if (!isRecord(result.value)) {
      throw new Error(
        `Parsed settings for component "${label}" must be an object`,
      );
    }
    return result.value;
  }

  const merged: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(jsonSchema.properties)) {
    if (prop !== undefined && prop.default !== undefined) {
      merged[key] = prop.default;
    }
  }
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

function effectiveProvisionId(p: ProvisionSpec): string {
  if (p.id !== undefined && p.id.trim().length > 0) {
    return p.id.trim();
  }
  if (isRuntimeProvision(p)) {
    return p.runtime;
  }
  if (isCoreResourceProvision(p)) {
    return p.resource.kind;
  }
  return "workload";
}

function mergeOutputsForProvision(
  baseOutputs: readonly OutputDefinition[],
  prov?: ProvisionSpec,
): readonly OutputDefinition[] {
  if (prov?.outputs === undefined) {
    return baseOutputs;
  }
  const overrides = normalizeOutputsRecord(prov.outputs);
  if (overrides.length === 0) {
    return baseOutputs;
  }
  const overrideMap = new Map<string, OutputDefinition>();
  for (const o of overrides) {
    overrideMap.set(o.name, o);
  }
  const merged: OutputDefinition[] = [];
  const seen = new Set<string>();
  for (const base of baseOutputs) {
    merged.push(overrideMap.get(base.name) ?? base);
    seen.add(base.name);
  }
  for (const o of overrides) {
    if (!seen.has(o.name)) {
      merged.push(o);
    }
  }
  return merged;
}

function computeAllowedActions(
  plugin: AnyPluginDefinition,
  role: TestRole,
  allow?: readonly string[],
): ReadonlySet<string> {
  if (allow !== undefined) {
    const set = new Set<string>();
    for (const dotPath of allow) {
      const segments = dotPath.split(".").filter(Boolean);
      set.add(toActionId(segments));
    }
    return set;
  }

  const level = ROLE_LEVEL[role];
  const allowed = new Set<string>();
  for (const action of plugin.resolvedActions) {
    if (ROLE_LEVEL[action.role] <= level) {
      allowed.add(action.id);
    }
  }
  return allowed;
}

function panelMatchesComponent(
  pluginName: string,
  componentTypeId: string,
  targets: readonly string[],
): boolean {
  const qualified = `${pluginName}/${componentTypeId}`;
  return targets.some(
    (t) => t === "*" || t === componentTypeId || t === qualified,
  );
}

function evaluateVisiblePanels(args: {
  readonly plugin: AnyPluginDefinition;
  readonly componentType: string;
  readonly componentName: string;
  readonly project: string;
  readonly environment: string;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly allowedActions: ReadonlySet<string>;
}): readonly string[] {
  const can = createCanProxy(args.allowedActions);
  const componentSummary: PanelComponentSummary = {
    name: args.componentName,
    type: args.componentType,
    project: args.project,
    environment: args.environment,
  };
  const visible: string[] = [];
  for (const panel of args.plugin.panels) {
    if (
      !panelMatchesComponent(
        args.plugin.name,
        args.componentType,
        panel.componentTypes,
      )
    ) {
      continue;
    }
    if (panel.visible === undefined) {
      visible.push(panel.id);
      continue;
    }
    if (
      panel.visible({
        can,
        settings: args.settings,
        component: componentSummary,
      })
    ) {
      visible.push(panel.id);
    }
  }
  return visible;
}

// ============================================================================
// Lazy Testcontainers bridge (only imported when .start() is called)
// ============================================================================

interface TestcontainersWaitStrategy {
  withStartupTimeout?(ms: number): TestcontainersWaitStrategy;
}

interface TestcontainersHttpWaitStrategy extends TestcontainersWaitStrategy {
  forStatusCodeMatching(
    predicate: (statusCode: number) => boolean,
  ): TestcontainersHttpWaitStrategy;
}

interface TestcontainersWaitApi {
  forListeningPorts(): TestcontainersWaitStrategy;
  forHttp(path: string, port: number): TestcontainersHttpWaitStrategy;
}

interface TestcontainersStartedContainer {
  getHost(): string;
  getMappedPort(port: number): number;
  exec(
    command: string[],
  ): Promise<{ readonly exitCode: number; readonly output: string }>;
  stop(): Promise<unknown>;
}

interface TestcontainersGenericContainer {
  withExposedPorts(...ports: number[]): TestcontainersGenericContainer;
  withEntrypoint(entrypoint: string[]): TestcontainersGenericContainer;
  withCommand(command: string[]): TestcontainersGenericContainer;
  withEnvironment(env: Record<string, string>): TestcontainersGenericContainer;
  withCopyContentToContainer(
    contents: { readonly content: string; readonly target: string }[],
  ): TestcontainersGenericContainer;
  withWaitStrategy(
    strategy: TestcontainersWaitStrategy,
  ): TestcontainersGenericContainer;
  withStartupTimeout(ms: number): TestcontainersGenericContainer;
  start(): Promise<TestcontainersStartedContainer>;
}

interface TestcontainersLoadedModule {
  readonly GenericContainer: new (
    image: string,
  ) => TestcontainersGenericContainer;
  readonly Wait: TestcontainersWaitApi;
}

function isTestcontainersModule(
  mod: unknown,
): mod is TestcontainersLoadedModule {
  if (!isRecord(mod)) {
    return false;
  }
  const wait = mod["Wait"];
  const waitHasStatics =
    (typeof wait === "object" && wait !== null) || typeof wait === "function";
  return (
    typeof mod["GenericContainer"] === "function" &&
    waitHasStatics &&
    "forListeningPorts" in wait &&
    typeof wait["forListeningPorts"] === "function" &&
    "forHttp" in wait &&
    typeof wait["forHttp"] === "function"
  );
}

async function loadTestcontainers(): Promise<TestcontainersLoadedModule> {
  const pkg = "testcontainers";
  let mod: unknown;
  try {
    mod = await import(pkg);
  } catch (directErr) {
    try {
      const cwdRequire = createRequire(
        pathToFileURL(path.join(process.cwd(), "package.json")).href,
      );
      const resolved = cwdRequire.resolve(pkg);
      mod = await import(pathToFileURL(resolved).href);
    } catch {
      throw new Error(
        'Calling .start() requires the "testcontainers" package to be installed (e.g. `npm i -D testcontainers`) and Docker to be running.',
        { cause: directErr },
      );
    }
  }
  const candidate =
    isRecord(mod) && isTestcontainersModule(mod["default"])
      ? mod["default"]
      : mod;
  if (!isTestcontainersModule(candidate)) {
    throw new Error(
      'Loaded "testcontainers" module does not export GenericContainer and Wait',
    );
  }
  return candidate;
}

async function checkTcpOpen(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

async function waitForExecReadiness(args: {
  readonly container: TestcontainersStartedContainer;
  readonly command: readonly string[];
  readonly tcpHost?: string;
  readonly tcpPort?: number;
  readonly timeoutMs: number;
}): Promise<void> {
  const deadline = Date.now() + args.timeoutMs;
  let lastOutput = "";
  let consecutiveOk = 0;

  while (Date.now() < deadline) {
    try {
      const execRes = await args.container.exec([...args.command]);
      lastOutput = execRes.output;
      if (execRes.exitCode === 0) {
        const tcpOk =
          args.tcpHost !== undefined && args.tcpPort !== undefined
            ? await checkTcpOpen(args.tcpHost, args.tcpPort, 1000)
            : true;
        if (tcpOk) {
          consecutiveOk += 1;
          if (consecutiveOk >= 2) {
            return;
          }
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
      }
      consecutiveOk = 0;
    } catch (err) {
      consecutiveOk = 0;
      lastOutput = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  throw new Error(
    `Container readiness exec [${args.command.join(" ")}] timed out after ${args.timeoutMs}ms${lastOutput.trim().length > 0 ? `: ${lastOutput.trim()}` : ""}`,
  );
}

// ============================================================================
// Component handle state & factory
// ============================================================================

interface ComponentTestState {
  readonly plugin: AnyPluginDefinition;
  readonly resolved: ResolvedComponent;
  readonly actionsById: ReadonlyMap<string, ResolvedAction>;
  readonly project: string;
  readonly environment: string;
  readonly namespace: string;
  readonly componentName: string;
  readonly provider?: string;
  readonly actor: ActionActorInfo;
  readonly role: TestRole;
  readonly allow?: readonly string[];
  readonly rawSettings: Readonly<Record<string, unknown>>;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly workload: RenderedWorkload;
  readonly renderedOutputs: Readonly<Record<string, string>>;
  readonly outputOverrides?: Readonly<Record<string, string>>;
  readonly outputs: Readonly<Record<string, string>>;
  readonly secrets: Readonly<Record<string, string>>;
  readonly variables: Readonly<Record<string, string>>;
  readonly platform: MemoryPlatform;
  readonly signal?: AbortSignal;
}

function selectProvisionForTest(
  comp: ResolvedComponent,
  provider?: string,
): ProvisionSpec | undefined {
  if (comp.provisions.length === 0) {
    return undefined;
  }
  if (provider !== undefined && provider.trim().length > 0) {
    const wanted = provider.trim();
    const matched = comp.provisions.find(
      (p) => effectiveProvisionId(p) === wanted,
    );
    if (matched === undefined) {
      const ids = comp.provisions
        .map((p) => effectiveProvisionId(p))
        .join(", ");
      throw new Error(
        `Unknown provider "${wanted}" for component "${comp.id}" (available: ${ids})`,
      );
    }
    return matched;
  }
  return (
    comp.provisions.find(
      (p) => isCoreResourceProvision(p) || isWorkloadProvision(p),
    ) ?? comp.provisions[0]
  );
}

const EMPTY_RENDERED_WORKLOAD: RenderedWorkload = {
  kind: "stateful",
  image: "",
  replicas: 0,
  command: [],
  args: [],
  env: {},
  inheritEnvVars: false,
  ports: [],
  files: [],
  volumes: [],
  resources: {},
  probes: {},
};

function buildComponentState(args: {
  readonly plugin: AnyPluginDefinition;
  readonly resolved: ResolvedComponent;
  readonly actionsById: ReadonlyMap<string, ResolvedAction>;
  readonly project?: string;
  readonly environment?: string;
  readonly namespace?: string;
  readonly componentName?: string;
  readonly provider?: string;
  readonly actor?: ActionActorInfo;
  readonly role?: TestRole;
  readonly allow?: readonly string[];
  readonly rawSettings?: Readonly<Record<string, unknown>>;
  readonly outputOverrides?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly variables?: Readonly<Record<string, string>>;
  readonly platform?: MemoryPlatform | CreateMemoryPlatformArgs;
  readonly serviceHost?: string;
  readonly servicePorts?: Readonly<Record<string, number>>;
  readonly signal?: AbortSignal;
}): ComponentTestState {
  const project = args.project ?? "test-project";
  const environment = args.environment ?? "test";
  const namespace = args.namespace ?? `${project}-${environment}`;
  const componentName = args.componentName ?? args.resolved.id;
  const rawSettings = args.rawSettings ?? {};
  const selectedProv = selectProvisionForTest(args.resolved, args.provider);
  const activeSettingsSchema = selectedProv?.settings ?? args.resolved.settings;
  const activeJsonSchema =
    selectedProv?.settings !== undefined
      ? compileSettingsSchema(selectedProv.settings)
      : args.resolved.settingsJsonSchema;
  const settings = parseSettingsWithSchema(
    activeSettingsSchema,
    activeJsonSchema,
    args.resolved.id,
    rawSettings,
  );
  const knownSettingsKeys = new Set(Object.keys(activeJsonSchema.properties));
  const effectiveOutputs = mergeOutputsForProvision(
    args.resolved.outputs,
    selectedProv,
  );

  const renderWorkloadSpec =
    selectedProv !== undefined
      ? isWorkloadProvision(selectedProv)
        ? selectedProv.workload
        : undefined
      : args.resolved.workload;
  const renderResourceSpec =
    selectedProv !== undefined && isCoreResourceProvision(selectedProv)
      ? selectedProv.resource
      : undefined;

  const rendered =
    renderWorkloadSpec !== undefined || renderResourceSpec !== undefined
      ? renderComponentWorkload({
          ...(renderWorkloadSpec !== undefined
            ? { workload: renderWorkloadSpec }
            : {}),
          ...(renderResourceSpec !== undefined
            ? { resource: renderResourceSpec }
            : {}),
          outputs: effectiveOutputs,
          settings,
          knownSettingsKeys,
          secrets: args.secrets,
          instance: componentName,
          component: componentName,
          environment,
          project,
          namespace,
          serviceHost: args.serviceHost,
          servicePorts: args.servicePorts,
        })
      : {
          workload: EMPTY_RENDERED_WORKLOAD,
          outputs: {},
          secrets: { ...(args.secrets ?? {}) },
        };

  const outputs: Readonly<Record<string, string>> = {
    ...rendered.outputs,
    ...(args.outputOverrides ?? {}),
  };

  const platform =
    args.platform === undefined
      ? createMemoryPlatform({
          settings,
          status: {
            image: rendered.workload.image,
            desiredReplicas: rendered.workload.replicas,
            readyReplicas: rendered.workload.replicas,
            availableReplicas: rendered.workload.replicas,
            updatedReplicas: rendered.workload.replicas,
          },
        })
      : isMemoryPlatform(args.platform)
        ? args.platform
        : createMemoryPlatform({
            settings,
            status: {
              image: rendered.workload.image,
              desiredReplicas: rendered.workload.replicas,
              readyReplicas: rendered.workload.replicas,
              availableReplicas: rendered.workload.replicas,
              updatedReplicas: rendered.workload.replicas,
            },
            ...args.platform,
          });

  return {
    plugin: args.plugin,
    resolved: args.resolved,
    actionsById: args.actionsById,
    project,
    environment,
    namespace,
    componentName,
    provider: args.provider,
    actor: args.actor ?? { user: "test-user", groups: [] },
    role: args.role ?? "admin",
    allow: args.allow,
    rawSettings,
    settings,
    workload: rendered.workload,
    renderedOutputs: rendered.outputs,
    outputOverrides: args.outputOverrides,
    outputs,
    secrets: rendered.secrets,
    variables: { ...(args.variables ?? {}) },
    platform,
    signal: args.signal,
  };
}

function buildLiveHandle(args: {
  readonly state: ComponentTestState;
  readonly rpcClient: ReturnType<
    typeof createConnectClient<typeof PluginService>
  >;
  readonly serverUrl: string;
  readonly headers: Record<string, string> | undefined;
  readonly containerHandle: LiveContainerHandle;
  readonly serviceHost: string;
  readonly servicePorts: Readonly<Record<string, number>>;
  readonly close: () => Promise<void>;
}): unknown {
  const { state } = args;
  const allowedActions = computeAllowedActions(
    state.plugin,
    state.role,
    state.allow,
  );
  const protoContext: ProtoActionContextPayload = {
    project: state.project,
    environment: state.environment,
    namespace: state.namespace,
    component: state.componentName,
    componentType: state.resolved.id,
    actor: {
      user: state.actor.user,
      groups: [...state.actor.groups],
    },
    settings: toJsonObject(state.settings),
    variables: { ...state.variables },
    outputs: { ...state.outputs },
    platformUrl: "",
    platformToken: "",
  };

  const actions = buildRpcCallerNode(
    state.plugin.actions,
    state.actionsById,
    [],
    args.rpcClient,
    protoContext,
    args.headers,
    { allowedActions, unwrapErrors: true },
  );

  return {
    settings: state.settings,
    workload: state.workload,
    outputs: state.outputs,
    secrets: state.secrets,
    platform: state.platform,
    actions,
    container: args.containerHandle,
    serverUrl: args.serverUrl,
    visiblePanels: () =>
      evaluateVisiblePanels({
        plugin: state.plugin,
        componentType: state.resolved.id,
        componentName: state.componentName,
        project: state.project,
        environment: state.environment,
        settings: state.settings,
        allowedActions,
      }),
    with: (
      overrides: TestComponentOverrides<
        AnyPluginDefinition,
        Record<string, unknown>
      >,
    ) => {
      const nextRawSettings =
        overrides.settings !== undefined
          ? { ...state.rawSettings, ...overrides.settings }
          : state.rawSettings;
      const nextOutputOverrides =
        overrides.outputs !== undefined
          ? { ...(state.outputOverrides ?? {}), ...overrides.outputs }
          : state.outputOverrides;
      const nextProject = overrides.project ?? state.project;
      const nextEnvironment = overrides.environment ?? state.environment;
      const nextNamespace =
        overrides.namespace ??
        (overrides.project !== undefined || overrides.environment !== undefined
          ? `${nextProject}-${nextEnvironment}`
          : state.namespace);
      const nextState = buildComponentState({
        plugin: state.plugin,
        resolved: state.resolved,
        actionsById: state.actionsById,
        project: nextProject,
        environment: nextEnvironment,
        namespace: nextNamespace,
        componentName: overrides.component ?? state.componentName,
        provider: overrides.provider ?? state.provider,
        actor: overrides.actor ?? state.actor,
        role: overrides.role ?? state.role,
        allow:
          overrides.allow !== undefined
            ? overrides.allow
            : overrides.role !== undefined
              ? undefined
              : state.allow,
        rawSettings: nextRawSettings,
        outputOverrides: nextOutputOverrides,
        secrets: overrides.secrets ?? state.secrets,
        variables: overrides.variables ?? state.variables,
        platform: overrides.platform ?? state.platform,
        serviceHost: args.serviceHost,
        servicePorts: args.servicePorts,
        signal: overrides.signal ?? state.signal,
      });
      return buildLiveHandle({
        ...args,
        state: nextState,
      });
    },
    close: args.close,
    [Symbol.asyncDispose]: args.close,
  };
}

function buildComponentHandle(state: ComponentTestState): unknown {
  const allowedActions = computeAllowedActions(
    state.plugin,
    state.role,
    state.allow,
  );
  const guardedPlatform = createCapabilityGuardedPlatform(
    state.plugin,
    state.platform,
  );
  const ctx = buildActionContext(state.plugin, {
    project: state.project,
    environment: state.environment,
    namespace: state.namespace,
    component: state.componentName,
    componentType: state.resolved.id,
    actor: state.actor,
    settings: state.settings,
    variables: state.variables,
    outputs: state.outputs,
    platform: guardedPlatform,
    signal: state.signal,
  });

  const actions = buildInProcessCallerNode(
    state.plugin.actions,
    state.actionsById,
    [],
    ctx,
    allowedActions,
  );

  return {
    settings: state.settings,
    workload: state.workload,
    outputs: state.outputs,
    secrets: state.secrets,
    platform: state.platform,
    actions,
    visiblePanels: () =>
      evaluateVisiblePanels({
        plugin: state.plugin,
        componentType: state.resolved.id,
        componentName: state.componentName,
        project: state.project,
        environment: state.environment,
        settings: state.settings,
        allowedActions,
      }),
    with: (
      overrides: TestComponentOverrides<
        AnyPluginDefinition,
        Record<string, unknown>
      >,
    ) => {
      const nextRawSettings =
        overrides.settings !== undefined
          ? { ...state.rawSettings, ...overrides.settings }
          : state.rawSettings;
      const nextOutputOverrides =
        overrides.outputs !== undefined
          ? { ...(state.outputOverrides ?? {}), ...overrides.outputs }
          : state.outputOverrides;
      const nextProject = overrides.project ?? state.project;
      const nextEnvironment = overrides.environment ?? state.environment;
      const nextNamespace =
        overrides.namespace ??
        (overrides.project !== undefined || overrides.environment !== undefined
          ? `${nextProject}-${nextEnvironment}`
          : state.namespace);
      const nextState = buildComponentState({
        plugin: state.plugin,
        resolved: state.resolved,
        actionsById: state.actionsById,
        project: nextProject,
        environment: nextEnvironment,
        namespace: nextNamespace,
        componentName: overrides.component ?? state.componentName,
        provider: overrides.provider ?? state.provider,
        actor: overrides.actor ?? state.actor,
        role: overrides.role ?? state.role,
        allow:
          overrides.allow !== undefined
            ? overrides.allow
            : overrides.role !== undefined
              ? undefined
              : state.allow,
        rawSettings: nextRawSettings,
        outputOverrides: nextOutputOverrides,
        secrets: overrides.secrets ?? state.secrets,
        variables: overrides.variables ?? state.variables,
        platform: overrides.platform ?? state.platform,
        signal: overrides.signal ?? state.signal,
      });
      return buildComponentHandle(nextState);
    },
    start: async (startOpts?: StartComponentArgs) => {
      const tc = await loadTestcontainers();
      const image = startOpts?.image ?? state.workload.image;
      const command = startOpts?.command ?? state.workload.command;
      const containerArgs = startOpts?.args ?? state.workload.args;
      const env: Record<string, string> = {
        ...state.workload.env,
        ...(startOpts?.env ?? {}),
      };
      const startupTimeoutMs = startOpts?.startupTimeoutMs ?? 90_000;
      const probe = startOpts?.ready ?? state.workload.probes.readiness;

      let builder = new tc.GenericContainer(image);
      if (state.workload.ports.length > 0) {
        builder = builder.withExposedPorts(
          ...state.workload.ports.map((p) => p.port),
        );
      }
      if (command.length > 0) {
        builder = builder.withEntrypoint([...command]);
      }
      if (containerArgs.length > 0) {
        builder = builder.withCommand([...containerArgs]);
      }
      if (Object.keys(env).length > 0) {
        builder = builder.withEnvironment(env);
      }
      if (state.workload.files.length > 0) {
        builder = builder.withCopyContentToContainer(
          state.workload.files.map((f) => ({
            content: f.content,
            target: f.path,
          })),
        );
      }

      if (probe?.httpGet !== undefined) {
        builder = builder.withWaitStrategy(
          tc.Wait.forHttp(
            probe.httpGet.path,
            probe.httpGet.port,
          ).forStatusCodeMatching((status) => status >= 200 && status < 400),
        );
      } else if (state.workload.ports.length > 0) {
        builder = builder.withWaitStrategy(tc.Wait.forListeningPorts());
      }
      builder = builder.withStartupTimeout(startupTimeoutMs);

      const started = await builder.start();
      try {
        const host = started.getHost();
        const servicePorts: Record<string, number> = {};
        const portsByNum = new Map<number, number>();
        for (const p of state.workload.ports) {
          const mapped = started.getMappedPort(p.port);
          servicePorts[p.name] = mapped;
          portsByNum.set(p.port, mapped);
        }

        if (probe?.exec !== undefined && probe.exec.length > 0) {
          const firstPort = state.workload.ports[0];
          const mappedTcpPort =
            firstPort !== undefined ? servicePorts[firstPort.name] : undefined;
          await waitForExecReadiness({
            container: started,
            command: probe.exec,
            tcpHost: mappedTcpPort !== undefined ? host : undefined,
            tcpPort: mappedTcpPort,
            timeoutMs: startupTimeoutMs,
          });
        }

        const liveState = buildComponentState({
          plugin: state.plugin,
          resolved: state.resolved,
          actionsById: state.actionsById,
          project: state.project,
          environment: state.environment,
          namespace: state.namespace,
          componentName: state.componentName,
          provider: state.provider,
          actor: state.actor,
          role: state.role,
          allow: state.allow,
          rawSettings: state.rawSettings,
          outputOverrides: state.outputOverrides,
          secrets: state.secrets,
          variables: state.variables,
          platform: state.platform,
          serviceHost: host,
          servicePorts,
          signal: state.signal,
        });

        const liveGuardedPlatform = createCapabilityGuardedPlatform(
          state.plugin,
          liveState.platform,
        );
        const token = startOpts?.token ?? "moonrake-test-token";
        const server = createPluginServer({
          plugin: state.plugin,
          token,
          platformOverride: liveGuardedPlatform,
        });
        const addr = await server.listen(0, "127.0.0.1");
        const transport = createConnectTransport({
          baseUrl: addr.url,
          httpVersion: "1.1",
        });
        const rpcClient = createConnectClient(PluginService, transport);

        const containerHandle: LiveContainerHandle = {
          host,
          port: (nameOrPort: string | number): number => {
            if (typeof nameOrPort === "number") {
              const mapped = portsByNum.get(nameOrPort);
              if (mapped === undefined) {
                throw new Error(
                  `Port ${nameOrPort} is not exposed by component "${state.resolved.id}"`,
                );
              }
              return mapped;
            }
            const mapped = servicePorts[nameOrPort];
            if (mapped === undefined) {
              throw new Error(
                `Named port "${nameOrPort}" is not exposed by component "${state.resolved.id}"`,
              );
            }
            return mapped;
          },
          exec: async (cmd: readonly string[]) => await started.exec([...cmd]),
        };

        let closed = false;
        const close = async (): Promise<void> => {
          if (closed) {
            return;
          }
          closed = true;
          try {
            await server.close();
          } finally {
            await started.stop();
          }
        };

        return buildLiveHandle({
          state: liveState,
          rpcClient,
          serverUrl: addr.url,
          headers: { [PLUGIN_TOKEN_HEADER]: token },
          containerHandle,
          serviceHost: host,
          servicePorts,
          close,
        });
      } catch (err) {
        await started.stop().catch(() => undefined);
        throw err;
      }
    },
  };
}

export function testPlugin<TPlugin extends AnyPluginDefinition>(
  plugin: TPlugin,
): PluginTestHarness<TPlugin>;
export function testPlugin(plugin: AnyPluginDefinition): unknown {
  const actionsById = new Map<string, ResolvedAction>();
  for (const action of plugin.resolvedActions) {
    actionsById.set(action.id, action);
  }
  const componentsById = new Map<string, ResolvedComponent>();
  for (const comp of plugin.resolvedComponents) {
    componentsById.set(comp.id, comp);
  }

  return {
    validate(opts?: ValidatePluginArgs<AnyPluginDefinition>): PluginManifest {
      const uiEntry =
        opts?.uiEntry ?? (plugin.panels.length > 0 ? "entry.js" : undefined);
      const manifest = serializeManifest(plugin, {
        ...(uiEntry !== undefined ? { uiEntry } : {}),
      });

      for (const comp of plugin.resolvedComponents) {
        const rawInput = opts?.settings?.[comp.id] ?? {};
        if (comp.provisions.length > 0) {
          for (const prov of comp.provisions) {
            if (!isCoreResourceProvision(prov) && !isWorkloadProvision(prov)) {
              continue;
            }
            const provSchema = prov.settings ?? comp.settings;
            const provJson =
              prov.settings !== undefined
                ? compileSettingsSchema(prov.settings)
                : comp.settingsJsonSchema;
            const parsedSettings = parseSettingsWithSchema(
              provSchema,
              provJson,
              comp.id,
              rawInput,
            );
            const knownSettingsKeys = new Set(Object.keys(provJson.properties));
            renderComponentWorkload({
              ...(isWorkloadProvision(prov) ? { workload: prov.workload } : {}),
              ...(isCoreResourceProvision(prov)
                ? { resource: prov.resource }
                : {}),
              outputs: mergeOutputsForProvision(comp.outputs, prov),
              settings: parsedSettings,
              knownSettingsKeys,
              instance: comp.id,
              component: comp.id,
            });
          }
        } else if (comp.workload !== undefined) {
          const parsedSettings = parseSettingsWithSchema(
            comp.settings,
            comp.settingsJsonSchema,
            comp.id,
            rawInput,
          );
          const knownSettingsKeys = new Set(
            Object.keys(comp.settingsJsonSchema.properties),
          );
          renderComponentWorkload({
            workload: comp.workload,
            outputs: comp.outputs,
            settings: parsedSettings,
            knownSettingsKeys,
            instance: comp.id,
            component: comp.id,
          });
        }
      }

      return manifest;
    },

    component(
      name: string,
      settings?: Readonly<Record<string, unknown>>,
    ): unknown {
      const resolved = componentsById.get(name);
      if (resolved === undefined) {
        const available = [...componentsById.keys()].join(", ");
        throw new Error(
          `Unknown component "${name}" in plugin "${plugin.name}" (available: ${available || "none"})`,
        );
      }
      const state = buildComponentState({
        plugin,
        resolved,
        actionsById,
        rawSettings: settings,
      });
      return buildComponentHandle(state);
    },
  };
}
