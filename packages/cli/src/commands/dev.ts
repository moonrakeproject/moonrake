import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseCommandArgs } from "../args.ts";
import {
  resolveClientContext,
  resolveEnvironment,
  resolveProject,
} from "../context.ts";
import { type BuiltPluginManifest, pluginLoader } from "../plugin_loader.ts";
import {
  CliError,
  type CliRuntime,
  isRecord,
  type JsonObject,
  readBoolean,
  readString,
} from "../types.ts";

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
  manifest: BuiltPluginManifest;
  uiOrigin: string;
  backendOrigin: string;
  backendToken: string;
  portForward?: PortForwardTarget;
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
  readonly close: () => Promise<void>;
}

interface ViteServerInstance {
  listen(port?: number): Promise<unknown>;
  close(): Promise<void>;
  httpServer?: {
    address(): string | { port: number } | null;
  } | null;
}

type ViteCreateServerFn = (
  inlineConfig: Record<string, unknown>,
) => Promise<ViteServerInstance>;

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

function isViteCreateServerFn(value: unknown): value is ViteCreateServerFn {
  return typeof value === "function";
}

function isViteServerInstance(value: unknown): value is ViteServerInstance {
  return (
    isRecord(value) &&
    typeof value["listen"] === "function" &&
    typeof value["close"] === "function"
  );
}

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
  const num = Number.parseInt(raw, 10);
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

async function tryStartViteDevServer(
  pluginDir: string,
  uiPort: number,
): Promise<LocalUiServerHandle | undefined> {
  try {
    const req = createRequire(join(pluginDir, "package.json"));
    const viteEntry = req.resolve("vite");
    const mod: unknown = await import(pathToFileURL(viteEntry).href);
    if (!isRecord(mod) || !isViteCreateServerFn(mod["createServer"])) {
      return undefined;
    }
    const server = await mod["createServer"]({
      root: pluginDir,
      server: {
        host: "127.0.0.1",
        port: uiPort,
        strictPort: false,
      },
      logLevel: "warn",
    });
    if (!isViteServerInstance(server)) {
      return undefined;
    }
    await server.listen(uiPort);
    const addr = server.httpServer?.address();
    const resolvedPort =
      addr && typeof addr !== "string" && typeof addr.port === "number"
        ? addr.port
        : uiPort;
    return {
      url: `http://127.0.0.1:${resolvedPort}`,
      port: resolvedPort,
      kind: "vite",
      close: async () => {
        await server.close();
      },
    };
  } catch {
    return undefined;
  }
}

async function startStaticFallbackUiServer(
  pluginDir: string,
  uiPort: number,
): Promise<LocalUiServerHandle> {
  const root = resolve(pluginDir);
  const server: Server = createHttpServer((req, res) => {
    const urlPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const relPath = urlPath.replace(/^\/+/, "");
    const target = resolve(root, relPath);
    if (
      !target.startsWith(root) ||
      !existsSync(target) ||
      statSync(target).isDirectory()
    ) {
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
    res.end(readFileSync(target));
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(uiPort, "127.0.0.1", () => {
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
    kind: "http",
    close: async () => {
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    },
  };
}

function resolveBackendEntry(pluginDir: string): string | undefined {
  const candidates = [
    "src/server.ts",
    "src/server.mts",
    "src/server.js",
    "src/server.mjs",
    "dist/server.js",
  ];
  for (const rel of candidates) {
    const full = join(pluginDir, rel);
    if (existsSync(full)) {
      return full;
    }
  }
  return undefined;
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
  const rawBody = readString(args.frame, "body");
  const bodyEncoding = readString(args.frame, "bodyEncoding");
  if (rawBody !== undefined && method !== "GET" && method !== "HEAD") {
    bodyBytes =
      bodyEncoding === "base64"
        ? new Uint8Array(Buffer.from(rawBody, "base64"))
        : new Uint8Array(Buffer.from(rawBody, "utf8"));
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
    args.sendFrame({
      type: "http_response",
      id,
      status: response.status,
      headers: resHeaders,
      body: binary ? rawBuf.toString("base64") : rawBuf.toString("utf8"),
      bodyEncoding: binary ? "base64" : "utf8",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    args.sendFrame({
      type: "http_response",
      id,
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: `Local UI proxy error: ${message}`,
      bodyEncoding: "utf8",
    });
  }
}

async function handleActionRequestFrame(args: {
  frame: JsonObject;
  backendOrigin: string;
  backendToken: string;
  portForward?: PortForwardTarget;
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
    args.frame["context"],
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
          message,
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
      const message = err instanceof Error ? err.message : String(err);
      args.sendFrame({
        type: "action_error",
        id,
        code: "unavailable",
        message: `Local backend request failed: ${message}`,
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
      },
    );

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => "");
      args.sendFrame({
        type: "action_error",
        id,
        code: `http_${response.status}`,
        message: text.trim() || response.statusText || "Stream failed",
      });
      return;
    }

    const reader = response.body.getReader();
    let buffer: Buffer = Buffer.alloc(0);
    let sentError = false;

    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) {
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
              args.sendFrame({
                type: "action_error",
                id,
                code: readString(errObj, "code") ?? "internal",
                message: readString(errObj, "message") ?? "Stream error",
              });
              sentError = true;
            }
          } else if (isRecord(parsedFrame)) {
            args.sendFrame({
              type: "action_event",
              id,
              event: readString(parsedFrame, "event") ?? "message",
              dataJson: readString(parsedFrame, "dataJson") ?? "",
              ...(typeof parsedFrame["binaryChunk"] === "string"
                ? { binaryChunk: parsedFrame["binaryChunk"] }
                : {}),
            });
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    if (!sentError) {
      args.sendFrame({
        type: "action_done",
        id,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    args.sendFrame({
      type: "action_error",
      id,
      code: "unavailable",
      message: `Local backend stream failed: ${message}`,
    });
  }
}

export async function createDevTunnelBridge(
  args: CreateDevTunnelBridgeArgs,
): Promise<DevTunnelBridge> {
  const wsUrl = toTunnelWebSocketUrl(args.serverUrl);
  const fetchFn = args.fetchFn ?? fetch;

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

  let resolveClosed: (() => void) | undefined;
  const closedPromise = new Promise<void>((resolvePromise) => {
    resolveClosed = resolvePromise;
  });

  await new Promise<void>((resolveOpen, rejectOpen) => {
    let settled = false;
    const onOpen = (): void => {
      if (settled) return;
      settled = true;
      ws.removeEventListener("error", onError);
      sendFrame({
        type: "register",
        plugin: args.manifest.name,
        manifest: args.manifest,
      });
      args.onLog?.(
        `Tunnel connected to ${wsUrl} for plugin "${args.manifest.name}"`,
      );
      resolveOpen();
    };
    const onError = (): void => {
      if (settled) return;
      settled = true;
      ws.removeEventListener("open", onOpen);
      rejectOpen(
        new CliError(`Failed to connect dev tunnel WebSocket to ${wsUrl}.`),
      );
    };
    ws.addEventListener("open", onOpen, { once: true });
    ws.addEventListener("error", onError, { once: true });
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
    if (type === "http_request") {
      void handleHttpRequestFrame({
        frame,
        uiOrigin: args.uiOrigin,
        fetchFn,
        sendFrame,
      });
    } else if (type === "action_request") {
      void handleActionRequestFrame({
        frame,
        backendOrigin: args.backendOrigin,
        backendToken: args.backendToken,
        portForward: args.portForward,
        fetchFn,
        sendFrame,
      });
    } else if (type === "ping") {
      sendFrame({ type: "pong" });
    }
  });

  ws.addEventListener("close", () => {
    resolveClosed?.();
  });

  ws.addEventListener("error", () => {
    args.onError?.("Dev tunnel WebSocket encountered an error.");
  });

  return {
    wsUrl,
    close: async () => {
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
      "Run local plugin UI + ConnectRPC backend connected to Moonrake via WebSocket reverse tunnel.",
      "",
      "Options:",
      "  --dir <path>           Plugin repository directory (defaults to cwd)",
      "  --url <url>            Moonrake server URL override",
      "  --project <project>       Project name (used with --component port-forward)",
      "  --env <environment>       Environment name (used with --component port-forward)",
      "  --component <component>   Cluster component to kubectl port-forward locally",
      "  --component-port <port>   Target component port for kubectl port-forward (default: 80)",
      "  --backend-port <port>     Local plugin ConnectRPC backend port (default: 8080)",
      "  --ui-port <port>          Local Vite UI dev server port (default: 5173)",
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

  // 1. Load plugin definition and build manifest.
  const loaded = await pluginLoader.loadPlugin({ pluginDir });
  const manifest = pluginLoader.buildPluginManifest({
    plugin: loaded.plugin,
    pluginApiVersion: loaded.pluginApiVersion,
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
  let backendChild: ChildProcess | undefined;
  let portForwardChild: ChildProcess | undefined;
  let tunnel: DevTunnelBridge | undefined;

  const cleanup = async (): Promise<void> => {
    if (tunnel) {
      await tunnel.close().catch(() => {});
      tunnel = undefined;
    }
    if (uiServer) {
      await uiServer.close().catch(() => {});
      uiServer = undefined;
    }
    killChildProcess(backendChild);
    backendChild = undefined;
    killChildProcess(portForwardChild);
    portForwardChild = undefined;
  };

  try {
    // 3. Start local UI dev server (Vite HMR if available, static ESM fallback otherwise).
    uiServer =
      (await tryStartViteDevServer(pluginDir, uiPort)) ??
      (await startStaticFallbackUiServer(pluginDir, uiPort));
    args.runtime.stdout.write(
      `Started local UI server (${uiServer.kind}) at ${uiServer.url}\n`,
    );

    // 4. Start local ConnectRPC backend with node --watch and random dev token.
    const devToken = randomBytes(24).toString("hex");
    const backendEntry = resolveBackendEntry(pluginDir);
    if (backendEntry) {
      backendChild = spawn(process.execPath, ["--watch", backendEntry], {
        cwd: pluginDir,
        env: {
          ...args.runtime.env,
          PORT: String(backendPort),
          HOST: "127.0.0.1",
          MOONRAKE_PLUGIN_TOKEN: devToken,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      backendChild.stdout?.on("data", (chunk: Buffer) => {
        args.runtime.stdout.write(`[backend] ${chunk.toString("utf8")}`);
      });
      backendChild.stderr?.on("data", (chunk: Buffer) => {
        args.runtime.stderr.write(`[backend] ${chunk.toString("utf8")}`);
      });
      args.runtime.stdout.write(
        `Started plugin backend watch on http://127.0.0.1:${backendPort}\n`,
      );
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
    tunnel = await createDevTunnelBridge({
      serverUrl: server.url,
      accessToken,
      manifest,
      uiOrigin: uiServer.url,
      backendOrigin: `http://127.0.0.1:${backendPort}`,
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
