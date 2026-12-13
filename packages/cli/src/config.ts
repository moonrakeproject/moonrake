import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  type CliConfig,
  CliError,
  isRecord,
  readString,
  type ServerConfig,
  type StoredAuth,
} from "./types.ts";

export interface ResolveConfigPathArgs {
  env?: Record<string, string | undefined>;
}

export interface LoadConfigArgs {
  env?: Record<string, string | undefined>;
}

export interface SaveConfigArgs {
  config: CliConfig;
  env?: Record<string, string | undefined>;
}

export interface SetServerAuthArgs {
  config: CliConfig;
  serverUrl: string;
  auth: StoredAuth;
  setCurrent?: boolean;
}

export interface ClearServerAuthArgs {
  config: CliConfig;
  serverUrl?: string;
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new CliError("Server URL cannot be empty.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliError(
      `Invalid server URL "${raw}". Expected an http:// or https:// URL.`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliError(
      `Unsupported server URL protocol "${parsed.protocol}". Expected http: or https:.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new CliError(
      "Server URL must not contain embedded username or password credentials.",
    );
  }
  if (
    parsed.search ||
    parsed.hash ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    throw new CliError(
      `Invalid server URL "${raw}": query strings and fragments are not supported.`,
    );
  }
  const normalized = parsed.toString();
  return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

function resolveConfigDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const moonrakeDir = env["MOONRAKE_CONFIG_DIR"]?.trim();
  if (moonrakeDir && moonrakeDir.length > 0) {
    return moonrakeDir;
  }
  const xdgConfigHome = env["XDG_CONFIG_HOME"]?.trim();
  if (xdgConfigHome && xdgConfigHome.length > 0) {
    return join(xdgConfigHome, "moonrake");
  }
  return join(homedir(), ".config", "moonrake");
}

function resolvePath(args: ResolveConfigPathArgs = {}): string {
  return join(resolveConfigDir(args.env), "config.json");
}

function parseStoredAuth(raw: unknown): StoredAuth | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const accessToken = readString(raw, "accessToken");
  if (!accessToken) {
    return undefined;
  }
  const auth: StoredAuth = { accessToken };
  const refreshToken = readString(raw, "refreshToken");
  if (refreshToken) {
    auth.refreshToken = refreshToken;
  }
  const expiresAt = readString(raw, "expiresAt");
  if (expiresAt) {
    auth.expiresAt = expiresAt;
  }
  const user = readString(raw, "user");
  if (user) {
    auth.user = user;
  }
  return auth;
}

function parseConfig(raw: unknown): CliConfig {
  if (!isRecord(raw)) {
    return { servers: {} };
  }
  const servers: Record<string, ServerConfig> = {};
  const rawServers = raw["servers"];
  if (isRecord(rawServers)) {
    for (const [key, entry] of Object.entries(rawServers)) {
      if (!isRecord(entry)) {
        continue;
      }
      const url = readString(entry, "url") ?? key;
      const serverConfig: ServerConfig = { url };
      const auth = parseStoredAuth(entry["auth"]);
      if (auth) {
        serverConfig.auth = auth;
      }
      servers[url] = serverConfig;
    }
  }
  const currentServer = readString(raw, "currentServer");
  const config: CliConfig = { servers };
  if (currentServer) {
    config.currentServer = currentServer;
  }
  return config;
}

function load(args: LoadConfigArgs = {}): CliConfig {
  const filePath = resolvePath(args);
  if (!existsSync(filePath)) {
    return { servers: {} };
  }
  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(`Failed to read config file "${filePath}": ${message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(`Invalid JSON in config file "${filePath}": ${message}`);
  }
  return parseConfig(parsed);
}

function safeChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Ignore permission-change errors on filesystems that do not support POSIX modes.
  }
}

function save(args: SaveConfigArgs): string {
  const filePath = resolvePath({ env: args.env });
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  safeChmod(dir, 0o700);

  const payload = `${JSON.stringify(args.config, null, 2)}\n`;
  const tmpPath = join(
    dir,
    `.config.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );

  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    safeChmod(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    safeChmod(filePath, 0o600);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort cleanup of temp file.
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(`Failed to write config file "${filePath}": ${message}`);
  }
  return filePath;
}

function getActiveServer(
  config: CliConfig,
  serverOverride?: string,
): ServerConfig | undefined {
  const url = serverOverride
    ? normalizeServerUrl(serverOverride)
    : config.currentServer;
  if (!url) {
    return undefined;
  }
  return config.servers[url] ?? { url };
}

function setServerAuth(args: SetServerAuthArgs): CliConfig {
  const url = normalizeServerUrl(args.serverUrl);
  const updated: ServerConfig = {
    url,
    auth: { ...args.auth },
  };
  const nextCurrent =
    args.setCurrent === false ? args.config.currentServer : url;
  return {
    ...(nextCurrent ? { currentServer: nextCurrent } : {}),
    servers: {
      ...args.config.servers,
      [url]: updated,
    },
  };
}

function clearServerAuth(args: ClearServerAuthArgs): {
  config: CliConfig;
  clearedServer?: string;
  hadToken: boolean;
} {
  const targetUrl = args.serverUrl
    ? normalizeServerUrl(args.serverUrl)
    : args.config.currentServer;
  if (!targetUrl) {
    return { config: args.config, hadToken: false };
  }
  const existing = args.config.servers[targetUrl];
  if (!existing) {
    return { config: args.config, clearedServer: targetUrl, hadToken: false };
  }
  const hadToken = existing.auth !== undefined;
  const nextServer: ServerConfig = {
    url: existing.url,
  };
  return {
    config: {
      ...(args.config.currentServer
        ? { currentServer: args.config.currentServer }
        : {}),
      servers: {
        ...args.config.servers,
        [targetUrl]: nextServer,
      },
    },
    clearedServer: targetUrl,
    hadToken,
  };
}

export const configStore = {
  resolvePath,
  load,
  save,
  getActiveServer,
  setServerAuth,
  clearServerAuth,
  normalizeServerUrl,
};
