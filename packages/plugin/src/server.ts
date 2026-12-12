import { timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import { create } from "@bufbuild/protobuf";
import {
  Code,
  ConnectError,
  type ConnectRouter,
  type HandlerContext,
} from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import {
  type ActionHandlerContext,
  ActionValidationError,
  type AnyActionDefinition,
  type PluginDefinition,
  type SettingsMigration,
  type SettingsMigrationsByComponentType,
} from "./define.js";
import { PLUGIN_API_VERSION } from "./manifest.js";
import {
  type ActionContext,
  HealthResponseSchema,
  type InvokeActionRequest,
  InvokeActionResponseSchema,
  type MigrateSettingsRequest,
  MigrateSettingsResponseSchema,
  PluginService,
  type StreamActionResponse,
  StreamActionResponseSchema,
} from "./proto.js";

export const PLUGIN_TOKEN_HEADER = "x-moonrake-plugin-token";

export interface CreatePluginServerArgs {
  readonly plugin: PluginDefinition;
  readonly migrations?: SettingsMigrationsByComponentType;
  readonly token?: string;
  readonly pluginApiVersion?: string;
}

export interface PluginServerAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface PluginServer {
  readonly handler: http.RequestListener;
  readonly listen: (
    port: number,
    host?: string,
  ) => Promise<PluginServerAddress>;
  readonly close: () => Promise<void>;
}

function verifyToken(expected: string, provided: string | null): boolean {
  if (provided === null) {
    return false;
  }
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (expectedBuf.length !== providedBuf.length) {
    timingSafeEqual(expectedBuf, expectedBuf);
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}

function parsePayloadJson(payloadJson: string): unknown {
  if (payloadJson.trim().length === 0) {
    return {};
  }
  try {
    return JSON.parse(payloadJson);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "malformed JSON payload";
    throw new ConnectError(
      `Invalid payload_json: ${message}`,
      Code.InvalidArgument,
    );
  }
}

function toActionHandlerContext(
  protoCtx: ActionContext | undefined,
  signal: AbortSignal,
): ActionHandlerContext {
  const settings: Record<string, unknown> = {};
  if (protoCtx?.settings !== undefined) {
    for (const [key, value] of Object.entries(protoCtx.settings)) {
      settings[key] = value;
    }
  }

  return {
    project: protoCtx?.project ?? "",
    environment: protoCtx?.environment ?? "",
    namespace: protoCtx?.namespace ?? "",
    component: protoCtx?.component ?? "",
    componentType: protoCtx?.componentType ?? "",
    actor: {
      user: protoCtx?.actor?.user ?? "",
      groups: [...(protoCtx?.actor?.groups ?? [])],
    },
    settings,
    variables: { ...(protoCtx?.variables ?? {}) },
    outputs: { ...(protoCtx?.outputs ?? {}) },
    signal,
  };
}

function mapActionError(err: unknown): ConnectError {
  if (err instanceof ConnectError) {
    return err;
  }
  if (err instanceof ActionValidationError) {
    return new ConnectError(
      err.message,
      err.phase === "input" ? Code.InvalidArgument : Code.Internal,
    );
  }
  if (err instanceof Error) {
    return new ConnectError(err.message, Code.Internal);
  }
  return new ConnectError("Action execution failed", Code.Internal);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSettingsObject(settingsJson: string): Record<string, unknown> {
  if (settingsJson.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(settingsJson);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "malformed settings JSON";
    throw new ConnectError(
      `Invalid settings_json: ${message}`,
      Code.InvalidArgument,
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new ConnectError(
      "Invalid settings_json: expected a JSON object",
      Code.InvalidArgument,
    );
  }
  return parsed;
}

function planMigrationChain(
  steps: readonly SettingsMigration[],
  fromVersion: number,
  toVersion: number,
  componentType: string,
): readonly SettingsMigration[] {
  const byFrom = new Map<number, SettingsMigration[]>();
  for (const step of steps) {
    if (step.to <= step.from) {
      continue;
    }
    const list = byFrom.get(step.from);
    if (list === undefined) {
      byFrom.set(step.from, [step]);
    } else {
      list.push(step);
    }
  }
  for (const list of byFrom.values()) {
    list.sort((a, b) => a.to - b.to);
  }

  interface QueueItem {
    readonly version: number;
    readonly chain: readonly SettingsMigration[];
  }
  const visited = new Set<number>([fromVersion]);
  const queue: QueueItem[] = [{ version: fromVersion, chain: [] }];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    const candidates = byFrom.get(current.version) ?? [];
    for (const step of candidates) {
      if (step.to > toVersion) {
        continue;
      }
      const nextChain = [...current.chain, step];
      if (step.to === toVersion) {
        return nextChain;
      }
      if (!visited.has(step.to)) {
        visited.add(step.to);
        queue.push({ version: step.to, chain: nextChain });
      }
    }
  }

  throw new ConnectError(
    `No migration path for component type "${componentType}" from v${fromVersion} to v${toVersion}`,
    Code.FailedPrecondition,
  );
}

export function createPluginServer(args: CreatePluginServerArgs): PluginServer {
  const { plugin } = args;
  const pluginApiVersion = args.pluginApiVersion ?? PLUGIN_API_VERSION;
  const configuredToken = args.token ?? process.env.MOONRAKE_PLUGIN_TOKEN;

  const actionsById = new Map<string, AnyActionDefinition>();
  for (const action of plugin.actions) {
    if (actionsById.has(action.id)) {
      throw new Error(`Duplicate action id "${action.id}" in plugin`);
    }
    actionsById.set(action.id, action);
  }

  const migrationsByComponentType = new Map<string, SettingsMigration[]>();
  const registerMigrations = (
    source: SettingsMigrationsByComponentType | undefined,
  ): void => {
    if (source === undefined) {
      return;
    }
    for (const [componentType, steps] of Object.entries(source)) {
      const existing = migrationsByComponentType.get(componentType) ?? [];
      existing.push(...steps);
      migrationsByComponentType.set(componentType, existing);
    }
  };
  registerMigrations(plugin.migrations);
  registerMigrations(args.migrations);

  const assertAuthorized = (context: HandlerContext): void => {
    if (configuredToken === undefined || configuredToken.length === 0) {
      return;
    }
    const provided = context.requestHeader.get(PLUGIN_TOKEN_HEADER);
    if (!verifyToken(configuredToken, provided)) {
      throw new ConnectError("Unauthorized plugin token", Code.Unauthenticated);
    }
  };

  const routes = (router: ConnectRouter): void => {
    router.service(PluginService, {
      async health() {
        return create(HealthResponseSchema, {
          status: "ok",
          pluginVersion: plugin.version,
          pluginApiVersion,
        });
      },

      async invokeAction(
        request: InvokeActionRequest,
        context: HandlerContext,
      ) {
        assertAuthorized(context);

        const action = actionsById.get(request.action);
        if (action === undefined) {
          throw new ConnectError(
            `Unknown action "${request.action}"`,
            Code.NotFound,
          );
        }
        if (action.streaming) {
          throw new ConnectError(
            `Action "${request.action}" is a streaming action; invoke it with StreamAction`,
            Code.InvalidArgument,
          );
        }

        const rawPayload = parsePayloadJson(request.payloadJson);
        const handlerCtx = toActionHandlerContext(
          request.context,
          context.signal,
        );

        try {
          const result = await action.execute(handlerCtx, rawPayload);
          const resultJson = JSON.stringify(
            result === undefined ? null : result,
          );
          return create(InvokeActionResponseSchema, {
            resultJson,
          });
        } catch (err) {
          throw mapActionError(err);
        }
      },

      async *streamAction(
        request: InvokeActionRequest,
        context: HandlerContext,
      ): AsyncGenerator<StreamActionResponse> {
        assertAuthorized(context);

        const action = actionsById.get(request.action);
        if (action === undefined) {
          throw new ConnectError(
            `Unknown action "${request.action}"`,
            Code.NotFound,
          );
        }
        if (!action.streaming) {
          throw new ConnectError(
            `Action "${request.action}" is not a streaming action; invoke it with InvokeAction`,
            Code.InvalidArgument,
          );
        }

        const rawPayload = parsePayloadJson(request.payloadJson);
        const handlerCtx = toActionHandlerContext(
          request.context,
          context.signal,
        );

        try {
          for await (const chunk of action.executeStream(
            handlerCtx,
            rawPayload,
          )) {
            yield create(StreamActionResponseSchema, {
              event: chunk.event,
              dataJson:
                chunk.data === undefined ? "" : JSON.stringify(chunk.data),
              binaryChunk: chunk.binaryChunk ?? new Uint8Array(0),
            });
          }
        } catch (err) {
          throw mapActionError(err);
        }
      },

      async migrateSettings(
        request: MigrateSettingsRequest,
        context: HandlerContext,
      ) {
        assertAuthorized(context);

        const componentType = request.componentType.trim();
        if (componentType.length === 0) {
          throw new ConnectError(
            "component_type is required",
            Code.InvalidArgument,
          );
        }
        if (request.toVersion < request.fromVersion) {
          throw new ConnectError(
            `Settings downgrade from v${request.fromVersion} to v${request.toVersion} is not supported`,
            Code.InvalidArgument,
          );
        }

        let current = parseSettingsObject(request.settingsJson);
        if (request.fromVersion === request.toVersion) {
          return create(MigrateSettingsResponseSchema, {
            settingsJson: JSON.stringify(current),
          });
        }

        const steps = migrationsByComponentType.get(componentType) ?? [];
        const chain = planMigrationChain(
          steps,
          request.fromVersion,
          request.toVersion,
          componentType,
        );

        for (const step of chain) {
          try {
            const next = await step.up(structuredClone(current));
            if (!isPlainRecord(next)) {
              throw new ConnectError(
                `Migration v${step.from}->v${step.to} for "${componentType}" did not return an object`,
                Code.Internal,
              );
            }
            current = next;
          } catch (err) {
            if (err instanceof ConnectError) {
              throw err;
            }
            const message = err instanceof Error ? err.message : String(err);
            throw new ConnectError(
              `Migration v${step.from}->v${step.to} for "${componentType}" failed: ${message}`,
              Code.Internal,
            );
          }
        }

        return create(MigrateSettingsResponseSchema, {
          settingsJson: JSON.stringify(current),
        });
      },
    });
  };

  const nodeAdapter = connectNodeAdapter({ routes });
  const handler: http.RequestListener = (req, res) => {
    nodeAdapter(req, res);
  };

  let activeServer: http.Server | null = null;

  const listen = async (
    port: number,
    host = "127.0.0.1",
  ): Promise<PluginServerAddress> => {
    if (activeServer !== null) {
      throw new Error("Plugin server is already listening");
    }

    const server = http.createServer(handler);
    activeServer = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        activeServer = null;
        reject(err);
      };
      server.once("error", onError);
      server.listen(port, host, () => {
        server.off("error", onError);
        resolve();
      });
    });

    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Failed to resolve bound server address");
    }

    const boundHost =
      address.address === "::" || address.address === "0.0.0.0"
        ? host
        : address.address;
    return {
      host: boundHost,
      port: address.port,
      url: `http://${boundHost}:${address.port}`,
    };
  };

  const close = async (): Promise<void> => {
    const server = activeServer;
    if (server === null) {
      return;
    }
    activeServer = null;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err !== undefined && err !== null) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  };

  return {
    handler,
    listen,
    close,
  };
}
