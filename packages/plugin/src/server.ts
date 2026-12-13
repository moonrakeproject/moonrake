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
  type AnyPluginDefinition,
  createRequireOutput,
  formatServiceHost,
  PluginError,
  type PluginErrorCode,
  type ResolvedAction,
} from "./define.js";
import { PLUGIN_API_VERSION } from "./manifest.js";
import {
  createDisabledPlatformClient,
  createHttpPlatformClient,
  type PluginPlatformClient,
} from "./platform.js";
import {
  type ActionContext,
  HealthResponseSchema,
  type InvokeActionRequest,
  InvokeActionResponseSchema,
  PluginService,
  type StreamActionResponse,
  StreamActionResponseSchema,
} from "./proto.js";

export const PLUGIN_TOKEN_HEADER = "x-moonrake-plugin-token";

export interface CreatePluginServerArgs {
  readonly plugin: AnyPluginDefinition;
  readonly token?: string;
  readonly pluginApiVersion?: string;
  readonly platformOverride?: PluginPlatformClient;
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

const PLUGIN_ERROR_CODE_MAP: Readonly<Record<PluginErrorCode, Code>> = {
  BAD_REQUEST: Code.InvalidArgument,
  UNAUTHORIZED: Code.Unauthenticated,
  FORBIDDEN: Code.PermissionDenied,
  NOT_FOUND: Code.NotFound,
  CONFLICT: Code.AlreadyExists,
  PRECONDITION_FAILED: Code.FailedPrecondition,
  UNAVAILABLE: Code.Unavailable,
  INTERNAL: Code.Internal,
};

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
    return undefined;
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
  platformOverride?: PluginPlatformClient,
): ActionHandlerContext {
  const settings: Record<string, unknown> = {};
  if (protoCtx?.settings !== undefined) {
    for (const [key, value] of Object.entries(protoCtx.settings)) {
      settings[key] = value;
    }
  }

  const namespace = protoCtx?.namespace ?? "";
  const component = protoCtx?.component ?? "";
  const outputs: Readonly<Record<string, string>> = {
    ...(protoCtx?.outputs ?? {}),
  };

  const platformUrl = protoCtx?.platformUrl?.trim() ?? "";
  const platformToken = protoCtx?.platformToken?.trim() ?? "";
  const platform =
    platformOverride ??
    (platformUrl.length > 0 && platformToken.length > 0
      ? createHttpPlatformClient({
          baseUrl: platformUrl,
          token: platformToken,
          signal,
        })
      : createDisabledPlatformClient());

  return {
    project: protoCtx?.project ?? "",
    environment: protoCtx?.environment ?? "",
    namespace,
    component,
    componentType: protoCtx?.componentType ?? "",
    serviceHost: formatServiceHost(component, namespace),
    actor: {
      user: protoCtx?.actor?.user ?? "",
      groups: [...(protoCtx?.actor?.groups ?? [])],
    },
    settings,
    variables: { ...(protoCtx?.variables ?? {}) },
    outputs,
    requireOutput: createRequireOutput(outputs),
    platform,
    signal,
  };
}

function mapActionError(err: unknown): ConnectError {
  if (err instanceof ConnectError) {
    return err;
  }
  if (err instanceof PluginError) {
    return new ConnectError(err.message, PLUGIN_ERROR_CODE_MAP[err.code]);
  }
  if (err instanceof ActionValidationError) {
    return new ConnectError(
      err.message,
      err.phase === "output" ? Code.Internal : Code.InvalidArgument,
    );
  }
  if (err instanceof Error) {
    return new ConnectError(err.message, Code.Internal);
  }
  return new ConnectError("Action execution failed", Code.Internal);
}

export function createPluginServer(args: CreatePluginServerArgs): PluginServer {
  const { plugin } = args;
  const pluginApiVersion = args.pluginApiVersion ?? PLUGIN_API_VERSION;

  if (args.token !== undefined && args.token.length === 0) {
    throw new Error(
      "Plugin token must not be empty. Omit token to run without authentication, or provide a non-empty token.",
    );
  }
  if (
    args.token === undefined &&
    process.env.MOONRAKE_PLUGIN_TOKEN !== undefined &&
    process.env.MOONRAKE_PLUGIN_TOKEN.length === 0
  ) {
    throw new Error(
      "MOONRAKE_PLUGIN_TOKEN must not be empty. Unset it to run without authentication, or provide a non-empty token.",
    );
  }
  const configuredToken = args.token ?? process.env.MOONRAKE_PLUGIN_TOKEN;

  const actionsById = new Map<string, ResolvedAction>();
  for (const action of plugin.resolvedActions) {
    if (actionsById.has(action.id)) {
      throw new Error(`Duplicate action id "${action.id}" in plugin`);
    }
    actionsById.set(action.id, action);
  }

  const assertAuthorized = (context: HandlerContext): void => {
    if (configuredToken === undefined) {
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
        if (action.streaming || action.execute === undefined) {
          throw new ConnectError(
            `Action "${request.action}" is a streaming action; invoke it with StreamAction`,
            Code.InvalidArgument,
          );
        }

        const rawPayload = parsePayloadJson(request.payloadJson);
        const handlerCtx = toActionHandlerContext(
          request.context,
          context.signal,
          args.platformOverride,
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
        if (!action.streaming || action.executeStream === undefined) {
          throw new ConnectError(
            `Action "${request.action}" is not a streaming action; invoke it with InvokeAction`,
            Code.InvalidArgument,
          );
        }

        const rawPayload = parsePayloadJson(request.payloadJson);
        const handlerCtx = toActionHandlerContext(
          request.context,
          context.signal,
          args.platformOverride,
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
    });
  };

  const healthPath = plugin.backend?.healthPath?.trim() || "/healthz";
  const healthPayload = JSON.stringify({
    status: "ok",
    plugin: plugin.name,
    version: plugin.version,
  });

  const nodeAdapter = connectNodeAdapter({ routes });
  const handler: http.RequestListener = (req, res) => {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end('{"error":"Invalid request URL"}');
      return;
    }
    if (
      pathname === healthPath &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      if (req.method === "HEAD") {
        res.end();
      } else {
        res.end(healthPayload);
      }
      return;
    }
    try {
      nodeAdapter(req, res);
    } catch {
      if (!res.headersSent) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end('{"error":"Invalid request"}');
      } else if (!res.writableEnded) {
        res.end();
      }
    }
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
      server.closeIdleConnections();
    });
  };

  return {
    handler,
    listen,
    close,
  };
}
