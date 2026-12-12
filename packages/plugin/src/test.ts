import type { JsonObject, JsonValue } from "@bufbuild/protobuf";
import { createClient as createConnectClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import {
  type ActionActorInfo,
  type ActionHandlerContext,
  type ActionTree,
  type AnyActionProcedure,
  type AnyPluginDefinition,
  createRequireOutput,
  formatServiceHost,
  isActionProcedure,
  PluginError,
  type ResolvedAction,
  type StreamActionEvent,
  toActionId,
} from "./define.js";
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
import { createPluginServer, PLUGIN_TOKEN_HEADER } from "./server.js";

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
      if (resolved.streaming) {
        out[key] = (input?: unknown) => {
          if (resolved.executeStream === undefined) {
            throw new Error(`Streaming action "${actionId}" has no executor`);
          }
          return resolved.executeStream(ctx, input);
        };
      } else {
        out[key] = async (input?: unknown) => {
          if (resolved.execute === undefined) {
            throw new Error(`Action "${actionId}" has no executor`);
          }
          return await resolved.execute(ctx, input);
        };
      }
    } else if (typeof entry === "object" && entry !== null) {
      out[key] = buildInProcessCallerNode(entry, actionsById, nextPath, ctx);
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

function buildRpcCallerNode(
  tree: ActionTree,
  actionsById: ReadonlyMap<string, ResolvedAction>,
  prefix: readonly string[],
  rpcClient: ReturnType<typeof createConnectClient<typeof PluginService>>,
  protoContext: {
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
  },
  headers: Record<string, string> | undefined,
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
      if (resolved.streaming) {
        out[key] = (
          input?: unknown,
        ): AsyncIterable<StreamActionEvent<unknown>> => {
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
            },
          };
        };
      } else {
        out[key] = async (input?: unknown): Promise<unknown> => {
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
  const protoContext = {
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
