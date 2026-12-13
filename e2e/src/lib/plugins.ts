import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const e2eRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const defaultCliBinPath = resolve(
  e2eRoot,
  "..",
  "packages",
  "cli",
  "dist",
  "bin.js",
);

export interface PluginRegistryEnvArgs {
  env?: Readonly<Record<string, string | undefined>>;
}

export interface ResolvePluginRefArgs {
  name: string;
  tag?: string;
  overrideEnvVar?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface FixturePluginRefs {
  readonly echoV1: string | null;
  readonly echoV2: string | null;
  readonly echoV2ExpandedPerms: string | null;
  readonly broken: string | null;
}

export interface PluginSseError {
  readonly code: string;
  readonly message: string;
  readonly plugin?: string;
}

export interface PluginSseEvent {
  readonly event: string;
  readonly id?: string;
  readonly rawData: string;
  readonly data: unknown;
  readonly binaryBase64?: string;
  readonly error?: PluginSseError;
}

export interface ParseSseStreamArgs {
  stream: ReadableStream<Uint8Array>;
  signal?: AbortSignal;
}

export interface CliStoredAuth {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  user?: string;
}

export interface CliStoredContext {
  project?: string;
  environment?: string;
}

export interface CreateCliWorkspaceArgs {
  serverUrl: string;
  auth?: CliStoredAuth;
  context?: CliStoredContext;
  prefix?: string;
}

export interface CliWorkspace {
  readonly rootDir: string;
  readonly configDir: string;
  readonly xdgConfigHome: string;
  readonly configPath: string;
  readonly env: Readonly<Record<string, string>>;
  cleanup(): void;
}

export interface RunCliArgs {
  args: readonly string[];
  workspace: CliWorkspace;
  binPath?: string;
  cwd?: string;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  extraEnv?: Readonly<Record<string, string>>;
}

export interface CliRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  parseJson(): unknown;
}

export interface StreamCliArgs {
  args: readonly string[];
  workspace: CliWorkspace;
  binPath?: string;
  cwd?: string;
  timeoutMs?: number;
  maxLines?: number;
  stopWhen?: (line: string, allLines: readonly string[]) => boolean;
  extraEnv?: Readonly<Record<string, string>>;
}

export interface CliStreamResult {
  readonly exitCode: number | null;
  readonly lines: readonly string[];
  readonly stdout: string;
  readonly stderr: string;
  readonly matched: boolean;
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

function normalizeRegistryBase(raw: string): string {
  const trimmed = raw.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed[end - 1] === "/") {
    end--;
  }
  return trimmed.slice(0, end);
}

function getPluginRegistry(args: PluginRegistryEnvArgs = {}): string | null {
  const env = args.env ?? process.env;
  const raw = env["E2E_PLUGIN_REGISTRY"]?.trim();
  if (!raw) {
    return null;
  }
  return normalizeRegistryBase(raw);
}

function hasPluginRegistry(args: PluginRegistryEnvArgs = {}): boolean {
  return getPluginRegistry(args) !== null;
}

function resolvePluginRef(args: ResolvePluginRefArgs): string | null {
  const env = args.env ?? process.env;
  if (args.overrideEnvVar) {
    const direct = env[args.overrideEnvVar]?.trim();
    if (direct) {
      return direct;
    }
  }
  const upperName = args.name.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const specific = env[`E2E_PLUGIN_${upperName}_REF`]?.trim();
  if (specific) {
    return specific;
  }
  const registry = getPluginRegistry({ env });
  if (!registry) {
    return null;
  }
  const tag = args.tag ?? env["E2E_PLUGIN_TAG"]?.trim() ?? "v0.1.0";
  return `${registry}/plugin-${args.name}:${tag}`;
}

function resolveFixtureRefs(
  args: PluginRegistryEnvArgs = {},
): FixturePluginRefs {
  const env = args.env ?? process.env;
  return {
    echoV1: resolvePluginRef({
      name: "echo",
      tag: "1.0.0",
      env,
    }),
    echoV2: resolvePluginRef({
      name: "echo",
      tag: "2.0.0",
      overrideEnvVar: "E2E_PLUGIN_ECHO_UPGRADE_REF",
      env,
    }),
    echoV2ExpandedPerms: resolvePluginRef({
      name: "echo",
      tag: "2.1.0",
      overrideEnvVar: "E2E_PLUGIN_ECHO_EXPANDED_PERMS_REF",
      env,
    }),
    broken: resolvePluginRef({
      name: "broken",
      tag: "1.0.0",
      env,
    }),
  };
}

function buildSseEvent(
  eventName: string | undefined,
  eventId: string | undefined,
  dataLines: readonly string[],
): PluginSseEvent | undefined {
  if (dataLines.length === 0) {
    return undefined;
  }
  const event = eventName && eventName.length > 0 ? eventName : "message";
  const rawData = dataLines.join("\n");

  let parsed: unknown = rawData;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    // Preserve plain text data when payload is not JSON.
  }

  let data: unknown = parsed;
  let binaryBase64: string | undefined;
  let error: PluginSseError | undefined;

  if (isRecord(parsed)) {
    const nestedError = parsed["error"];
    if (event === "error" && isRecord(nestedError)) {
      error = {
        code: readString(nestedError, "code") ?? "INTERNAL",
        message: readString(nestedError, "message") ?? rawData,
        plugin: readString(nestedError, "plugin"),
      };
    } else if ("data" in parsed || "binaryBase64" in parsed) {
      data = parsed["data"];
      binaryBase64 = readString(parsed, "binaryBase64");
    }
  }

  return {
    event,
    ...(eventId !== undefined ? { id: eventId } : {}),
    rawData,
    data,
    ...(binaryBase64 !== undefined ? { binaryBase64 } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

function parseSseText(text: string): PluginSseEvent[] {
  const events: PluginSseEvent[] = [];
  let eventName: string | undefined;
  let eventId: string | undefined;
  let dataLines: string[] = [];

  const flush = (): void => {
    const ev = buildSseEvent(eventName, eventId, dataLines);
    if (ev !== undefined) {
      events.push(ev);
    }
    eventName = undefined;
    eventId = undefined;
    dataLines = [];
  };

  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      flush();
      continue;
    }
    if (line.startsWith(":")) {
      continue;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      eventName = value;
    } else if (field === "id") {
      eventId = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  flush();
  return events;
}

async function* parseSseStream(
  args: ParseSseStreamArgs,
): AsyncGenerator<PluginSseEvent, void, void> {
  const reader = args.stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName: string | undefined;
  let eventId: string | undefined;
  let dataLines: string[] = [];

  const flush = (): PluginSseEvent | undefined => {
    const ev = buildSseEvent(eventName, eventId, dataLines);
    eventName = undefined;
    eventId = undefined;
    dataLines = [];
    return ev;
  };

  const processLine = (rawLine: string): PluginSseEvent | undefined => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      return flush();
    }
    if (line.startsWith(":")) {
      return undefined;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      eventName = value;
    } else if (field === "id") {
      eventId = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
    return undefined;
  };

  try {
    while (true) {
      if (args.signal?.aborted) {
        break;
      }
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        if (args.signal?.aborted) {
          break;
        }
        const ready = processLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        if (ready !== undefined) {
          yield ready;
          if (args.signal?.aborted) {
            break;
          }
        }
        nl = buffer.indexOf("\n");
      }
    }

    buffer += decoder.decode();
    if (!args.signal?.aborted && buffer.length > 0) {
      const ready = processLine(buffer);
      if (ready !== undefined) {
        yield ready;
      }
    }
    if (!args.signal?.aborted) {
      const trailing = flush();
      if (trailing !== undefined) {
        yield trailing;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors on already-closed streams.
    }
    reader.releaseLock();
  }
}

function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  const parsed = new URL(trimmed).toString();
  return parsed.endsWith("/") ? parsed.slice(0, -1) : parsed;
}

function createCliWorkspace(args: CreateCliWorkspaceArgs): CliWorkspace {
  const rootDir = mkdtempSync(
    join(tmpdir(), args.prefix ?? "moonrake-e2e-cli-"),
  );
  const xdgConfigHome = join(rootDir, "xdg");
  const configDir = join(rootDir, "config");
  const configPath = join(configDir, "config.json");

  const normalizedUrl = normalizeServerUrl(args.serverUrl);
  const serverEntry: Record<string, unknown> = { url: normalizedUrl };
  if (args.auth) {
    serverEntry["auth"] = { ...args.auth };
  }
  if (args.context) {
    serverEntry["context"] = { ...args.context };
  }

  const configPayload = {
    currentServer: normalizedUrl,
    servers: {
      [normalizedUrl]: serverEntry,
    },
  };

  const xdgMoonrakeDir = join(xdgConfigHome, "moonrake");
  writeFileWithDirs(configPath, `${JSON.stringify(configPayload, null, 2)}\n`);
  writeFileWithDirs(
    join(xdgMoonrakeDir, "config.json"),
    `${JSON.stringify(configPayload, null, 2)}\n`,
  );

  const env: Record<string, string> = {
    MOONRAKE_CONFIG_DIR: configDir,
    XDG_CONFIG_HOME: xdgConfigHome,
    NO_COLOR: "1",
  };

  return {
    rootDir,
    configDir,
    xdgConfigHome,
    configPath,
    env,
    cleanup(): void {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

function writeFileWithDirs(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, { encoding: "utf8" });
}

function buildSpawnEnv(
  workspace: CliWorkspace,
  extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...workspace.env,
    ...(extraEnv ?? {}),
  };
}

function runCli(args: RunCliArgs): Promise<CliRunResult> {
  const binPath = args.binPath ?? defaultCliBinPath;
  const timeoutMs = args.timeoutMs ?? 60_000;

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [binPath, ...args.args], {
      cwd: args.cwd ?? e2eRoot,
      env: buildSpawnEnv(args.workspace, args.extraEnv),
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const killChild = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already exited.
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    const onAbort = (): void => {
      killChild();
    };
    if (args.signal) {
      if (args.signal.aborted) {
        killChild();
      } else {
        args.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.on("error", (err) => {
      clearTimeout(timer);
      args.signal?.removeEventListener("abort", onAbort);
      rejectPromise(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      args.signal?.removeEventListener("abort", onAbort);
      resolvePromise({
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout,
        stderr,
        timedOut,
        parseJson(): unknown {
          return JSON.parse(stdout);
        },
      });
    });

    if (args.stdin !== undefined) {
      child.stdin.write(args.stdin);
    }
    child.stdin.end();
  });
}

function streamCli(args: StreamCliArgs): Promise<CliStreamResult> {
  const binPath = args.binPath ?? defaultCliBinPath;
  const timeoutMs = args.timeoutMs ?? 30_000;

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [binPath, ...args.args], {
      cwd: args.cwd ?? e2eRoot,
      env: buildSpawnEnv(args.workspace, args.extraEnv),
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let lineBuffer = "";
    const lines: string[] = [];
    let matched = false;
    let stopping = false;

    const stopChild = (): void => {
      if (stopping) return;
      stopping = true;
      try {
        child.kill("SIGINT");
      } catch {
        // Ignore if already exited.
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore if already exited.
        }
      }, 2_000).unref();
    };

    const handleLine = (rawLine: string): void => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length === 0) return;
      lines.push(line);
      if (args.stopWhen?.(line, lines)) {
        matched = true;
        stopChild();
        return;
      }
      if (args.maxLines !== undefined && lines.length >= args.maxLines) {
        matched = true;
        stopChild();
      }
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      lineBuffer += chunk;
      let nl = lineBuffer.indexOf("\n");
      while (nl !== -1) {
        handleLine(lineBuffer.slice(0, nl));
        lineBuffer = lineBuffer.slice(nl + 1);
        nl = lineBuffer.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const timer = setTimeout(() => {
      stopChild();
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (lineBuffer.length > 0) {
        handleLine(lineBuffer);
        lineBuffer = "";
      }
      resolvePromise({
        exitCode: code,
        lines,
        stdout,
        stderr,
        matched,
      });
    });

    child.stdin.end();
  });
}

export const plugins = {
  defaultCliBinPath,
  getPluginRegistry,
  hasPluginRegistry,
  resolvePluginRef,
  resolveFixtureRefs,
  parseSseText,
  parseSseStream,
  createCliWorkspace,
  runCli,
  streamCli,
};
