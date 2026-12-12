import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  type FSWatcher,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch,
} from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { extname, join, resolve, sep } from "node:path";
import { parseCommandArgs } from "../args.ts";
import {
  resolveClientContext,
  resolveEnvironment,
  resolveProject,
} from "../context.ts";
import { type BuiltPluginManifest, pluginLoader } from "../plugin_loader.ts";
import { schemaSnapshot } from "../schema_snapshot.ts";
import {
  CliError,
  type CliRuntime,
  isRecord,
  type JsonObject,
  readBoolean,
  readString,
} from "../types.ts";
import { viteLoader } from "../vite_loader.ts";
import { type RunningPluginBackendServer, serveCommand } from "./serve.ts";

export interface DevCommandArgs {
  argv: readonly string[];
  runtime: CliRuntime;
  globalUrl?: string;
}

export interface PortForwardTarget {
  host: string;
  port: number;
}

export interface CreateDevTunnelBridgeArgs {
  serverUrl: string;
  accessToken: string;
  manifest: BuiltPluginManifest | JsonObject;
  uiOrigin: string;
  backendOrigin: string;
  backendToken: string;
  portForward?: PortForwardTarget;
  registerTimeoutMs?: number;
  fetchFn?: typeof fetch;
  onLog?: (line: string) => void;
  onError?: (line: string) => void;
}

export interface DevTunnelBridge {
  readonly wsUrl: string;
  readonly close: () => Promise<void>;
  readonly waitUntilClosed: () => Promise<void>;
}

interface LocalUiServerHandle {
  readonly url: string;
  readonly port: number;
  readonly kind: "vite" | "http";
  readonly rebuild?: () => Promise<void>;
  readonly close: () => Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".ts": "application/javascript; charset=utf-8",
  ".tsx": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
};

const DEFAULT_REGISTER_TIMEOUT_MS = 15_000;

function toTunnelWebSocketUrl(serverUrl: string): string {
  const parsed = new URL(serverUrl);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  const basePath = parsed.pathname.endsWith("/")
    ? parsed.pathname.slice(0, -1)
    : parsed.pathname;
  parsed.pathname = `${basePath}/api/dev/plugins/tunnel`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function parsePortFlag(
  raw: string | undefined,
  fallback: number,
  name: string,
): number {
  if (raw === undefined) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliError(
      `Invalid "--${name}" port "${raw}". Expected an integer between 0 and 65535.`,
    );
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new CliError(
      `Invalid "--${name}" port "${raw}". Expected an integer between 0 and 65535.`,
    );
  }
  return num;
}

async function allocateFreePort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolvePromise, rejectPromise) => {
    srv.once("error", rejectPromise);
    srv.listen(0, "127.0.0.1", () => {
      srv.off("error", rejectPromise);
      resolvePromise();
    });
  });
  const addr = srv.address();
  await new Promise<void>((resolvePromise) => {
    srv.close(() => resolvePromise());
  });
  if (!addr || typeof addr === "string") {
    throw new CliError("Failed to allocate local port.");
  }
  return addr.port;
}

function stripDevUiPrefix(pathname: string): string {
  if (pathname === "/dev/ui") {
    return "/";
  }
  if (pathname.startsWith("/dev/ui/")) {
    return pathname.slice("/dev/ui".length);
  }
  return pathname;
}

async function startStaticUiHttpServer(args: {
  serveRoot: string;
  uiPort: number;
  kind: "vite" | "http";
  entryFilePath?: string;
  rebuild?: () => Promise<void>;
  onClose?: () => void;
}): Promise<LocalUiServerHandle> {
  const root = resolve(args.serveRoot);
  const server: Server = createHttpServer((req, res) => {
    const rawPathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const normalizedPathname = stripDevUiPrefix(rawPathname);
    const relPath = normalizedPathname.replace(/^\/+/, "");

    let target: string;
    if (args.entryFilePath && (relPath === "entry.js" || relPath === "")) {
      target = args.entryFilePath;
    } else {
      target = resolve(root, relPath);
      if (target !== root && !target.startsWith(root + sep)) {
        res.statusCode = 403;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("Forbidden");
        return;
      }
    }

    if (!existsSync(target) || statSync(target).isDirectory()) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Not found");
      return;
    }

    const ext = extname(target).toLowerCase();
    res.statusCode = 200;
    res.setHeader(
      "Content-Type",
      MIME_TYPES[ext] ?? "application/octet-stream",
    );
    res.setHeader("Cache-Control", "no-store");
    res.end(readFileSync(target));
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(args.uiPort, "127.0.0.1", () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new CliError("Failed to bind local UI dev server.");
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    kind: args.kind,
    rebuild: args.rebuild,
    close: async () => {
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      });
      args.onClose?.();
    },
  };
}

async function startLocalUiServer(args: {
  pluginDir: string;
  panelsEntryPath?: string;
  uiPort: number;
}): Promise<LocalUiServerHandle> {
  if (args.panelsEntryPath) {
    const panelsEntryPath = args.panelsEntryPath;
    const viteBuild = await viteLoader.tryLoadViteBuild(args.pluginDir);
    if (viteBuild) {
      const uiOutDir = join(args.pluginDir, ".moonrake", "dev-ui");
      mkdirSync(uiOutDir, { recursive: true });

      const buildOnce = async (): Promise<void> => {
        await viteBuild({
          root: args.pluginDir,
          configFile: false,
          logLevel: "warn",
          build: {
            outDir: uiOutDir,
            emptyOutDir: true,
            sourcemap: "inline",
            rollupOptions: viteLoader.createPluginUiRollupOptions({
              panelsEntryPath,
            }),
          },
        });
      };

      await buildOnce();

      return await startStaticUiHttpServer({
        serveRoot: uiOutDir,
        uiPort: args.uiPort,
        kind: "vite",
        rebuild: buildOnce,
        onClose: () => {
          rmSync(uiOutDir, { recursive: true, force: true });
        },
      });
    }
  }

  return await startStaticUiHttpServer({
    serveRoot: args.pluginDir,
    uiPort: args.uiPort,
    kind: "http",
    entryFilePath: args.panelsEntryPath,
  });
}

function rewriteActionContextForPortForward(
  rawContext: unknown,
  portForward: PortForwardTarget | undefined,
): JsonObject {
  const ctx: JsonObject = isRecord(rawContext) ? { ...rawContext } : {};
  if (!portForward) {
    return ctx;
  }

  const rewriteMap = (rawMap: unknown): Record<string, string> => {
    const out: Record<string, string> = {};
    if (isRecord(rawMap)) {
      for (const [k, v] of Object.entries(rawMap)) {
        if (typeof v === "string") {
          out[k] = v;
        }
      }
    }
    out["HOST"] = portForward.host;
    out["PORT"] = String(portForward.port);
    return out;
  };

  ctx["outputs"] = rewriteMap(ctx["outputs"]);
  if (isRecord(ctx["variables"])) {
    ctx["variables"] = rewriteMap(ctx["variables"]);
  }
  return ctx;
}

function encodeConnectEnvelope(payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header[0] = 0; // uncompressed data frame
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function isBinaryContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  if (
    lower.startsWith("text/") ||
    lower.includes("javascript") ||
    lower.includes("json") ||
    lower.includes("xml") ||
    lower.includes("svg") ||
    lower.includes("css") ||
    lower.includes("ecmascript")
  ) {
    return false;
  }
  return lower.length > 0;
}

function readHeadersMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(raw)) {
    return out;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") {
      out[key] = value;
    } else if (Array.isArray(value)) {
      const first = value.find(
        (item): item is string => typeof item === "string",
      );
      if (first !== undefined) {
        out[key] = first;
      }
    }
  }
  return out;
}

async function handleHttpRequestFrame(args: {
  frame: JsonObject;
  uiOrigin: string;
  fetchFn: typeof fetch;
  sendFrame: (payload: JsonObject) => void;
}): Promise<void> {
  const id = readString(args.frame, "id") ?? "";
  const method = (readString(args.frame, "method") ?? "GET").toUpperCase();
  const rawPath = readString(args.frame, "path") ?? "/";
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const reqHeaders = readHeadersMap(args.frame["headers"]);
  delete reqHeaders["host"];
  delete reqHeaders["Host"];

  let bodyBytes: Uint8Array | undefined;
  const rawBodyBase64 = readString(args.frame, "bodyBase64");
  const rawBody = readString(args.frame, "body");
  const bodyEncoding = readString(args.frame, "bodyEncoding");
  if (method !== "GET" && method !== "HEAD") {
    if (rawBodyBase64 !== undefined && rawBodyBase64.length > 0) {
      bodyBytes = new Uint8Array(Buffer.from(rawBodyBase64, "base64"));
    } else if (rawBody !== undefined) {
      bodyBytes =
        bodyEncoding === "base64"
          ? new Uint8Array(Buffer.from(rawBody, "base64"))
          : new Uint8Array(Buffer.from(rawBody, "utf8"));
    }
  }

  try {
    const response = await args.fetchFn(`${args.uiOrigin}${normalizedPath}`, {
      method,
      headers: reqHeaders,
      body: bodyBytes,
    });
    const resHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      resHeaders[key] = value;
    });
    const contentType = response.headers.get("content-type") ?? "";
    const rawBuf = Buffer.from(await response.arrayBuffer());
    const binary = isBinaryContentType(contentType);
    const bodyBase64 = rawBuf.toString("base64");
    args.sendFrame({
      type: "http_response",
      id,
      status: response.status,
      headers: resHeaders,
      body: binary ? bodyBase64 : rawBuf.toString("utf8"),
      bodyEncoding: binary ? "base64" : "utf8",
      bodyBase64,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errText = `Local UI proxy error: ${message}`;
    args.sendFrame({
      type: "http_response",
      id,
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: errText,
      bodyEncoding: "utf8",
      bodyBase64: Buffer.from(errText, "utf8").toString("base64"),
    });
  }
}

function readActionContextFromFrame(frame: JsonObject): unknown {
  if (isRecord(frame["context"])) {
    return frame["context"];
  }
  const contextJson = readString(frame, "contextJson");
  if (contextJson && contextJson.trim().length > 0) {
    try {
      return JSON.parse(contextJson);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function handleActionRequestFrame(args: {
  frame: JsonObject;
  backendOrigin: string;
  backendToken: string;
  portForward?: PortForwardTarget;
  signal: AbortSignal;
  fetchFn: typeof fetch;
  sendFrame: (payload: JsonObject) => void;
}): Promise<void> {
  const id = readString(args.frame, "id") ?? "";
  const action = readString(args.frame, "action") ?? "";
  const streaming = readBoolean(args.frame, "streaming") ?? false;
  const payloadJson =
    readString(args.frame, "payloadJson") ??
    (args.frame["payload"] !== undefined
      ? JSON.stringify(args.frame["payload"])
      : "{}");
  const context = rewriteActionContextForPortForward(
    readActionContextFromFrame(args.frame),
    args.portForward,
  );

  const rpcBody = JSON.stringify({
    action,
    context,
    payloadJson,
  });

  if (!streaming) {
    try {
      const response = await args.fetchFn(
        `${args.backendOrigin}/moonrake.plugin.v1.PluginService/InvokeAction`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "X-Moonrake-Plugin-Token": args.backendToken,
          },
          body: rpcBody,
          signal: args.signal,
        },
      );
      const text = await response.text();
      let parsed: unknown;
      if (text.trim().length > 0) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = undefined;
        }
      }
      if (!response.ok) {
        const code =
          (isRecord(parsed) ? readString(parsed, "code") : undefined) ??
          `http_${response.status}`;
        const message =
          (isRecord(parsed) ? readString(parsed, "message") : undefined) ??
          (text.trim() || response.statusText);
        args.sendFrame({
          type: "action_error",
          id,
          code,
          errorCode: code,
          message,
          error: message,
        });
        return;
      }

      const resultJson =
        (isRecord(parsed) ? readString(parsed, "resultJson") : undefined) ??
        "null";
      let result: unknown;
      try {
        result = JSON.parse(resultJson);
      } catch {
        result = resultJson;
      }
      args.sendFrame({
        type: "action_response",
        id,
        resultJson,
        result,
      });
    } catch (err) {
      if (args.signal.aborted) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const errMsg = `Local backend request failed: ${message}`;
      args.sendFrame({
        type: "action_error",
        id,
        code: "unavailable",
        errorCode: "unavailable",
        message: errMsg,
        error: errMsg,
      });
    }
    return;
  }

  // Streaming ConnectRPC call (application/connect+json with 5-byte envelope framing).
  try {
    const envelope = encodeConnectEnvelope(Buffer.from(rpcBody, "utf8"));
    const response = await args.fetchFn(
      `${args.backendOrigin}/moonrake.plugin.v1.PluginService/StreamAction`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/connect+json",
          "Connect-Protocol-Version": "1",
          "X-Moonrake-Plugin-Token": args.backendToken,
        },
        body: new Uint8Array(envelope),
        signal: args.signal,
      },
    );

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => "");
      const code = `http_${response.status}`;
      const message = text.trim() || response.statusText || "Stream failed";
      args.sendFrame({
        type: "action_error",
        id,
        code,
        errorCode: code,
        message,
        error: message,
      });
      return;
    }

    const reader = response.body.getReader();
    const onAbort = (): void => {
      void reader.cancel().catch(() => {});
    };
    args.signal.addEventListener("abort", onAbort, { once: true });

    let buffer: Buffer = Buffer.alloc(0);
    let sentError = false;

    try {
      while (!args.signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done || args.signal.aborted) {
          break;
        }
        buffer = Buffer.concat([buffer, Buffer.from(chunk.value)]);
        while (buffer.length >= 5) {
          const flags = buffer[0] ?? 0;
          const length = buffer.readUInt32BE(1);
          if (buffer.length < 5 + length) {
            break;
          }
          const frameBytes = buffer.subarray(5, 5 + length);
          buffer = buffer.subarray(5 + length);
          const frameText = frameBytes.toString("utf8");
          let parsedFrame: unknown;
          try {
            parsedFrame =
              frameText.trim().length > 0 ? JSON.parse(frameText) : {};
          } catch {
            parsedFrame = undefined;
          }

          const isEndStream = (flags & 2) !== 0;
          if (isEndStream) {
            if (isRecord(parsedFrame) && isRecord(parsedFrame["error"])) {
              const errObj = parsedFrame["error"];
              const code = readString(errObj, "code") ?? "internal";
              const message = readString(errObj, "message") ?? "Stream error";
              args.sendFrame({
                type: "action_error",
                id,
                code,
                errorCode: code,
                message,
                error: message,
              });
              sentError = true;
            }
          } else if (isRecord(parsedFrame)) {
            const binaryChunk =
              typeof parsedFrame["binaryChunk"] === "string"
                ? parsedFrame["binaryChunk"]
                : undefined;
            args.sendFrame({
              type: "action_event",
              id,
              event: readString(parsedFrame, "event") ?? "message",
              dataJson: readString(parsedFrame, "dataJson") ?? "",
              ...(binaryChunk !== undefined
                ? { binaryChunk, binaryBase64: binaryChunk }
                : {}),
            });
          }
        }
      }
    } finally {
      args.signal.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }

    if (!sentError && !args.signal.aborted) {
      args.sendFrame({
        type: "action_done",
        id,
      });
    }
  } catch (err) {
    if (args.signal.aborted) {
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    const errMsg = `Local backend stream failed: ${message}`;
    args.sendFrame({
      type: "action_error",
      id,
      code: "unavailable",
      errorCode: "unavailable",
      message: errMsg,
      error: errMsg,
    });
  }
}

export async function createDevTunnelBridge(
  args: CreateDevTunnelBridgeArgs,
): Promise<DevTunnelBridge> {
  const wsUrl = toTunnelWebSocketUrl(args.serverUrl);
  const fetchFn = args.fetchFn ?? fetch;
  const registerTimeoutMs =
    args.registerTimeoutMs ?? DEFAULT_REGISTER_TIMEOUT_MS;
  const pluginName =
    isRecord(args.manifest) && typeof args.manifest["name"] === "string"
      ? args.manifest["name"]
      : "";

  const ws = new WebSocket(wsUrl, {
    headers: {
      Authorization: `Bearer ${args.accessToken}`,
    },
  });

  const sendFrame = (payload: JsonObject): void => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  };

  const activeControllers = new Set<AbortController>();
  const abortAllActive = (): void => {
    for (const controller of activeControllers) {
      controller.abort();
    }
    activeControllers.clear();
  };

  let resolveClosed: (() => void) | undefined;
  const closedPromise = new Promise<void>((resolvePromise) => {
    resolveClosed = resolvePromise;
  });

  let registered = false;
  let resolveRegistered: (() => void) | undefined;
  let rejectRegistered: ((err: Error) => void) | undefined;

  const registrationPromise = new Promise<void>(
    (resolvePromise, rejectPromise) => {
      resolveRegistered = resolvePromise;
      rejectRegistered = rejectPromise;
    },
  );

  const registerTimer = setTimeout(() => {
    if (!registered) {
      registered = true;
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        try {
          ws.close(4008, "registration timeout");
        } catch {
          // Ignore invalid close state errors during timeout teardown.
        }
      }
      rejectRegistered?.(
        new CliError(
          `Timed out waiting for dev tunnel registration confirmation from ${wsUrl}.`,
        ),
      );
    }
  }, registerTimeoutMs);

  const settleRegistered = (err?: Error): void => {
    if (registered) {
      return;
    }
    registered = true;
    clearTimeout(registerTimer);
    if (err) {
      rejectRegistered?.(err);
    } else {
      resolveRegistered?.();
    }
  };

  ws.addEventListener("open", () => {
    sendFrame({
      type: "register",
      plugin: pluginName,
      manifest: args.manifest,
    });
  });

  ws.addEventListener("message", (event) => {
    const raw =
      typeof event.data === "string"
        ? event.data
        : event.data instanceof ArrayBuffer
          ? Buffer.from(event.data).toString("utf8")
          : String(event.data);

    let frame: unknown;
    try {
      frame = JSON.parse(raw);
    } catch {
      args.onError?.("Received malformed JSON frame on dev tunnel.");
      return;
    }
    if (!isRecord(frame)) {
      return;
    }

    const type = readString(frame, "type");
    if (type === "registered") {
      args.onLog?.(`Tunnel connected to ${wsUrl} for plugin "${pluginName}"`);
      settleRegistered();
      return;
    }
    if (type === "http_request") {
      void handleHttpRequestFrame({
        frame,
        uiOrigin: args.uiOrigin,
        fetchFn,
        sendFrame,
      });
    } else if (type === "action_request") {
      const controller = new AbortController();
      activeControllers.add(controller);
      void handleActionRequestFrame({
        frame,
        backendOrigin: args.backendOrigin,
        backendToken: args.backendToken,
        portForward: args.portForward,
        signal: controller.signal,
        fetchFn,
        sendFrame,
      }).finally(() => {
        activeControllers.delete(controller);
      });
    } else if (type === "ping") {
      sendFrame({ type: "pong" });
    }
  });

  ws.addEventListener("close", (event) => {
    abortAllActive();
    if (!registered) {
      const reason =
        typeof event.reason === "string" && event.reason.trim().length > 0
          ? `: ${event.reason.trim()}`
          : "";
      settleRegistered(
        new CliError(`Dev tunnel registration rejected by ${wsUrl}${reason}.`),
      );
    }
    resolveClosed?.();
  });

  ws.addEventListener("error", () => {
    if (!registered) {
      settleRegistered(
        new CliError(`Failed to connect dev tunnel WebSocket to ${wsUrl}.`),
      );
      return;
    }
    args.onError?.("Dev tunnel WebSocket encountered an error.");
  });

  await registrationPromise;

  return {
    wsUrl,
    close: async () => {
      abortAllActive();
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close(1000, "shutdown");
      }
      await closedPromise;
    },
    waitUntilClosed: () => closedPromise,
  };
}

function killChildProcess(child: ChildProcess | undefined): void {
  if (!child || child.killed) {
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore errors when child already exited.
  }
}

function printHelp(runtime: CliRuntime): void {
  runtime.stdout.write(
    [
      "Usage: moonrake dev [options]",
      "",
      "Run local plugin UI (src/panels.ts -> entry.js) + ConnectRPC backend (from src/plugin.ts) connected via WebSocket reverse tunnel.",
      "",
      "Options:",
      "  --dir <path>              Plugin repository directory (defaults to cwd)",
      "  --url <url>               Moonrake server URL override",
      "  --project <project>       Project name (used with --component port-forward)",
      "  --env <environment>       Environment name (used with --component port-forward)",
      "  --component <component>   Cluster component to kubectl port-forward locally",
      "  --component-port <port>   Target component port for kubectl port-forward (default: 80)",
      "  --backend-port <port>     Local plugin ConnectRPC backend port (default: 8080)",
      "  --ui-port <port>          Local UI dev server port (default: 5173)",
      "  -h, --help                Show help",
      "",
    ].join("\n"),
  );
}

async function run(args: DevCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      dir: { kind: "string", short: "d" },
      url: { kind: "string", short: "u" },
      project: { kind: "string", short: "p" },
      env: { kind: "string", short: "e" },
      component: { kind: "string", short: "c" },
      "component-port": { kind: "string" },
      "backend-port": { kind: "string" },
      "ui-port": { kind: "string" },
      help: { kind: "boolean", short: "h" },
    },
  });

  if (parsed.booleans["help"]) {
    printHelp(args.runtime);
    return 0;
  }

  const pluginDir = parsed.strings["dir"]
    ? resolve(args.runtime.cwd, parsed.strings["dir"])
    : resolve(args.runtime.cwd);
  const backendPort = parsePortFlag(
    parsed.strings["backend-port"],
    8080,
    "backend-port",
  );
  const uiPort = parsePortFlag(parsed.strings["ui-port"], 5173, "ui-port");
  const componentPort = parsePortFlag(
    parsed.strings["component-port"],
    80,
    "component-port",
  );

  // 1. Load plugin definition, panels (src/panels.ts), and migration schemaVersions.
  const loaded = await pluginLoader.loadPlugin({ pluginDir });
  const loadedPanels = await pluginLoader.loadPanels({ pluginDir });
  const panels = loadedPanels?.panels ?? [];
  const uiEntry = panels.length > 0 ? "entry.js" : undefined;
  const journal = schemaSnapshot.readJournal({ pluginDir });
  const schemaVersions = schemaSnapshot.deriveSchemaVersions(
    journal,
    loaded.plugin.componentTypes.map((ct) => ct.id),
  );

  const manifest = await pluginLoader.serializePluginManifest({
    plugin: loaded.plugin,
    pluginApiVersion: loaded.pluginApiVersion,
    panels,
    ...(uiEntry !== undefined ? { uiEntry } : {}),
    schemaVersions,
    rawPlugin: loaded.rawPlugin,
    pluginDir,
  });

  // 2. Resolve server URL and Bearer token.
  const { server } = resolveClientContext({
    runtime: args.runtime,
    serverUrl: parsed.strings["url"] ?? args.globalUrl,
    requireAuth: true,
  });
  const accessToken = server.auth?.accessToken;
  if (!accessToken) {
    throw new CliError(
      `Not authenticated for ${server.url}. Run "moonrake login --url ${server.url}" first.`,
    );
  }

  let uiServer: LocalUiServerHandle | undefined;
  let backendServer: RunningPluginBackendServer | undefined;
  let srcWatcher: FSWatcher | undefined;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  let portForwardChild: ChildProcess | undefined;
  let tunnel: DevTunnelBridge | undefined;

  const cleanup = async (): Promise<void> => {
    if (reloadTimer) {
      clearTimeout(reloadTimer);
      reloadTimer = undefined;
    }
    if (srcWatcher) {
      srcWatcher.close();
      srcWatcher = undefined;
    }
    if (tunnel) {
      await tunnel.close().catch(() => {});
      tunnel = undefined;
    }
    if (uiServer) {
      await uiServer.close().catch(() => {});
      uiServer = undefined;
    }
    if (backendServer) {
      await backendServer.close().catch(() => {});
      backendServer = undefined;
    }
    killChildProcess(portForwardChild);
    portForwardChild = undefined;
  };

  try {
    // 3. Start local UI server serving src/panels.ts as entry.js + chunks (under / and /dev/ui/*).
    uiServer = await startLocalUiServer({
      pluginDir,
      panelsEntryPath: loadedPanels?.entryPath,
      uiPort,
    });
    args.runtime.stdout.write(
      `Started local UI server (${uiServer.kind}) at ${uiServer.url} (entry: ${uiEntry ?? "none"})\n`,
    );

    // 4. Run plugin backend directly from src/plugin.ts via serve runner (no src/server.ts needed!).
    const devToken = randomBytes(24).toString("hex");
    const shouldServeBackend =
      pluginLoader.isSdkPluginDefinition(loaded.rawPlugin) &&
      (loaded.plugin.actions.length > 0 || loaded.plugin.backend !== undefined);

    const startOrRestartBackend = async (): Promise<void> => {
      if (!shouldServeBackend) {
        return;
      }
      const prev = backendServer;
      backendServer = undefined;
      if (prev) {
        await prev.close().catch(() => {});
      }
      backendServer = await serveCommand.startPluginBackendServer({
        pluginDir,
        entryFile: loaded.entryPath,
        port: backendPort,
        host: "127.0.0.1",
        token: devToken,
      });
    };

    if (shouldServeBackend) {
      await startOrRestartBackend();
      args.runtime.stdout.write(
        `Started plugin backend from ${loaded.entryPath} on ${backendServer?.url ?? `http://127.0.0.1:${backendPort}`}\n`,
      );
    }

    // Watch src/ for changes and restart backend + rebuild UI cleanly.
    const srcDir = join(pluginDir, "src");
    if (existsSync(srcDir) && (shouldServeBackend || uiServer.rebuild)) {
      let reloading = false;
      let pendingReload = false;

      const triggerReload = async (): Promise<void> => {
        if (reloading) {
          pendingReload = true;
          return;
        }
        reloading = true;
        try {
          if (shouldServeBackend) {
            await startOrRestartBackend();
            args.runtime.stdout.write("[dev] Reloaded plugin backend\n");
          }
          if (uiServer?.rebuild) {
            await uiServer.rebuild();
            args.runtime.stdout.write("[dev] Rebuilt UI bundle (entry.js)\n");
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          args.runtime.stderr.write(`[dev] Reload failed: ${message}\n`);
        } finally {
          reloading = false;
          if (pendingReload) {
            pendingReload = false;
            void triggerReload();
          }
        }
      };

      srcWatcher = watch(srcDir, { recursive: true }, () => {
        if (reloadTimer) {
          clearTimeout(reloadTimer);
        }
        reloadTimer = setTimeout(() => {
          reloadTimer = undefined;
          void triggerReload();
        }, 150);
      });
    }

    // 5. Optional kubectl port-forward when --component is provided.
    let portForward: PortForwardTarget | undefined;
    const componentName = parsed.strings["component"]?.trim();
    if (componentName && componentName.length > 0) {
      const project = resolveProject(parsed.strings["project"], server);
      const env = resolveEnvironment(parsed.strings["env"], server);
      const namespace = `${project}-${env}`;
      const localPort = await allocateFreePort();
      portForwardChild = spawn(
        "kubectl",
        [
          "port-forward",
          "-n",
          namespace,
          `svc/${componentName}`,
          `${localPort}:${componentPort}`,
        ],
        {
          env: args.runtime.env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      portForwardChild.stderr?.on("data", (chunk: Buffer) => {
        args.runtime.stderr.write(`[port-forward] ${chunk.toString("utf8")}`);
      });
      portForward = { host: "127.0.0.1", port: localPort };
      args.runtime.stdout.write(
        `Port-forwarding ${namespace}/svc/${componentName}:${componentPort} -> 127.0.0.1:${localPort}\n`,
      );
    }

    // 6. Connect WebSocket reverse tunnel to Moonrake backend.
    const backendOrigin =
      backendServer?.url ?? `http://127.0.0.1:${backendPort}`;
    tunnel = await createDevTunnelBridge({
      serverUrl: server.url,
      accessToken,
      manifest,
      uiOrigin: uiServer.url,
      backendOrigin,
      backendToken: devToken,
      portForward,
      fetchFn: args.runtime.fetchFn,
      onLog: (line) => args.runtime.stdout.write(`${line}\n`),
      onError: (line) => args.runtime.stderr.write(`${line}\n`),
    });

    args.runtime.stdout.write("Press Ctrl+C to stop.\n");

    // 7. Wait until tunnel closes, AbortSignal fires, or SIGINT/SIGTERM arrives.
    await new Promise<void>((resolveWait) => {
      const finish = (): void => {
        process.off("SIGINT", finish);
        process.off("SIGTERM", finish);
        args.runtime.signal?.removeEventListener("abort", finish);
        resolveWait();
      };
      if (args.runtime.signal?.aborted) {
        finish();
        return;
      }
      process.once("SIGINT", finish);
      process.once("SIGTERM", finish);
      args.runtime.signal?.addEventListener("abort", finish, { once: true });
      void tunnel?.waitUntilClosed().then(finish);
    });
  } finally {
    await cleanup();
  }

  return 0;
}

export const devCommand = {
  run,
  createDevTunnelBridge,
  toTunnelWebSocketUrl,
};
