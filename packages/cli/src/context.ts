import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createClient, type MoonrakeClient } from "./client.ts";
import { configStore } from "./config.ts";
import {
  type CliConfig,
  CliError,
  type CliRuntime,
  isRecord,
  type JsonObject,
  type ServerConfig,
} from "./types.ts";

export interface ResolveClientArgs {
  runtime: CliRuntime;
  serverUrl?: string;
  requireAuth?: boolean;
}

export interface ResolvedClientContext {
  config: CliConfig;
  server: ServerConfig;
  client: MoonrakeClient;
}

export interface ReadJsonObjectArgs {
  inlineJson?: string;
  filePath?: string;
  cwd: string;
  flagName: string;
  fileFlagName: string;
  allowEmpty?: boolean;
}

export interface ApplySetPairsArgs {
  base: JsonObject;
  pairs: readonly string[];
}

export function resolveClientContext(
  args: ResolveClientArgs,
): ResolvedClientContext {
  const config = configStore.load({ env: args.runtime.env });
  const envUrl = args.runtime.env["MOONRAKE_URL"]?.trim();
  const explicitUrl =
    args.serverUrl ?? (envUrl && envUrl.length > 0 ? envUrl : undefined);
  const server = configStore.getActiveServer(config, explicitUrl);

  if (!server) {
    throw new CliError(
      'Not logged in to any Moonrake server. Run "moonrake login --url <url>" first.',
    );
  }

  if (args.requireAuth !== false && !server.auth?.accessToken) {
    throw new CliError(
      `Not authenticated for ${server.url}. Run "moonrake login --url ${server.url}" first.`,
    );
  }

  const client = createClient({
    serverUrl: server.url,
    auth: server.auth,
    fetchFn: args.runtime.fetchFn,
    onTokenRefresh: (refreshedAuth) => {
      const latest = configStore.load({ env: args.runtime.env });
      const updated = configStore.setServerAuth({
        config: latest,
        serverUrl: server.url,
        auth: refreshedAuth,
      });
      configStore.save({ config: updated, env: args.runtime.env });
    },
  });

  return { config, server, client };
}

export function resolveProject(
  flagProject: string | undefined,
  server: ServerConfig,
): string {
  const project = flagProject?.trim() || server.context?.project?.trim();
  if (!project) {
    throw new CliError(
      'No project specified. Pass "--project <project>" or run "moonrake use <project> [environment]".',
    );
  }
  return project;
}

export function resolveEnvironment(
  flagEnv: string | undefined,
  server: ServerConfig,
): string {
  const env = flagEnv?.trim() || server.context?.environment?.trim();
  if (!env) {
    throw new CliError(
      'No environment specified. Pass "--env <environment>" or run "moonrake use <project> <environment>".',
    );
  }
  return env;
}

export function readJsonObjectInput(args: ReadJsonObjectArgs): JsonObject {
  if (args.inlineJson !== undefined && args.filePath !== undefined) {
    throw new CliError(
      `Pass either "${args.flagName}" or "${args.fileFlagName}", not both.`,
    );
  }

  let rawText: string | undefined;
  let sourceLabel = args.flagName;

  if (args.inlineJson !== undefined) {
    rawText = args.inlineJson;
  } else if (args.filePath !== undefined) {
    const absPath = resolve(args.cwd, args.filePath);
    sourceLabel = absPath;
    try {
      rawText = readFileSync(absPath, "utf8");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new CliError(`Failed to read file "${absPath}": ${message}`);
    }
  } else if (args.allowEmpty !== false) {
    return {};
  } else {
    throw new CliError(
      `Missing input: provide "${args.flagName}" or "${args.fileFlagName}".`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(`Invalid JSON in ${sourceLabel}: ${message}`);
  }

  if (!isRecord(parsed)) {
    throw new CliError(`Expected a JSON object in ${sourceLabel}.`);
  }
  return parsed;
}

export function parseScalarValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "true") {
    return true;
  }
  if (trimmed === "false") {
    return false;
  }
  if (trimmed === "null") {
    return null;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      return num;
    }
  }
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall back to raw string if not valid JSON.
    }
  }
  return raw;
}

function cloneJsonObject(obj: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(obj)) {
    if (isRecord(value)) {
      out[key] = cloneJsonObject(value);
    } else if (Array.isArray(value)) {
      out[key] = value.map((item) =>
        isRecord(item) ? cloneJsonObject(item) : item,
      );
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function applySetPairs(args: ApplySetPairsArgs): JsonObject {
  const result = cloneJsonObject(args.base);

  for (const pair of args.pairs) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) {
      throw new CliError(
        `Invalid "--set" entry "${pair}". Expected "key=value".`,
      );
    }
    const keyPath = pair.slice(0, eqIdx).trim();
    const rawValue = pair.slice(eqIdx + 1);
    const segments = keyPath.split(".").filter((seg) => seg.length > 0);
    if (segments.length === 0) {
      throw new CliError(`Invalid "--set" key in "${pair}".`);
    }

    let cursor: JsonObject = result;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (!seg) {
        continue;
      }
      const next = cursor[seg];
      if (isRecord(next)) {
        cursor = next;
      } else {
        const created: JsonObject = {};
        cursor[seg] = created;
        cursor = created;
      }
    }
    const leaf = segments[segments.length - 1];
    if (leaf) {
      cursor[leaf] = parseScalarValue(rawValue);
    }
  }

  return result;
}

export function deepMergeObjects(
  base: JsonObject,
  patch: JsonObject,
): JsonObject {
  const merged = cloneJsonObject(base);
  for (const [key, value] of Object.entries(patch)) {
    const existing = merged[key];
    if (isRecord(existing) && isRecord(value)) {
      merged[key] = deepMergeObjects(existing, value);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}
