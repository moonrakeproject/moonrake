import { existsSync, readFileSync } from "node:fs";
import type * as http from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CliError,
  isRecord,
  type JsonObject,
  readBoolean,
  readNumber,
  readString,
  readStringArray,
} from "./types.ts";

export const DNS_1035_LABEL_RE = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;
export const DEFAULT_PLUGIN_API_VERSION = "1.0";
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const VALID_ROLES: ReadonlySet<string> = new Set([
  "viewer",
  "deployer",
  "editor",
  "admin",
]);
const VALID_CAPABILITIES: ReadonlySet<string> = new Set([
  "component:read",
  "component:write",
  "jobs:run",
]);
const VALID_WORKLOAD_KINDS: ReadonlySet<string> = new Set([
  "stateless",
  "stateful",
]);

export const VALID_MOONRAKE_WIDGETS: ReadonlySet<string> = new Set([
  "text",
  "textarea",
  "password",
  "number",
  "select",
  "switch",
  "checkbox",
  "code",
  "json",
  "key-value",
  "tags",
]);

export const VALID_MOONRAKE_SCOPES: ReadonlySet<string> = new Set([
  "project",
  "component",
  "environment",
  "both",
]);

export const VALID_MOONRAKE_LANGUAGES: ReadonlySet<string> = new Set([
  "sql",
  "json",
  "text",
]);

export interface LoadedOutputDefinition {
  name: string;
  value?: string;
  backends?: Record<string, JsonObject>;
  description?: string;
  sensitive?: boolean;
}

export interface LoadedRuntimeLocalAsset {
  kind: "file" | "dir";
  path: string;
  dest: string;
}

export interface LoadedRuntimeRemoteHelmAsset {
  kind: "helm-remote";
  chart: string;
  repo?: string;
  version: string;
  dest: string;
}

export type LoadedRuntimeAssetSource =
  | LoadedRuntimeLocalAsset
  | LoadedRuntimeRemoteHelmAsset;

export interface LoadedProvisionDefinition {
  id?: string;
  displayName?: string;
  description?: string;
  runtime?: string;
  workload?: JsonObject;
  resource?: JsonObject;
  config?: JsonObject;
  settingsSchema?: JsonObject;
  rawSettings?: unknown;
  outputs?: LoadedOutputDefinition[];
  assets?: LoadedRuntimeAssetSource[];
}

export interface LoadedComponentTypeDefinition {
  id: string;
  displayName: string;
  description?: string;
  icon?: string;
  schemaVersion: number;
  workload?: JsonObject;
  provisions?: LoadedProvisionDefinition[];
  settingsSchema: JsonObject;
  rawSettings?: unknown;
  outputs: LoadedOutputDefinition[];
}

export interface LoadedPanelDefinition {
  id: string;
  title: string;
  icon?: string;
  componentTypes: string[];
}

export interface LoadedActionDefinition {
  id: string;
  displayName: string;
  description?: string;
  componentTypes: string[];
  role: string;
  mutating: boolean;
  streaming: boolean;
  inputSchema?: JsonObject;
  outputSchema?: JsonObject;
}

export interface LoadedBackendConfig {
  image?: string;
  port?: number;
  healthPath?: string;
}

export interface LoadedPluginDefinition {
  name: string;
  displayName: string;
  description?: string;
  version: string;
  icon?: string;
  homepage?: string;
  repository?: string;
  componentTypes: LoadedComponentTypeDefinition[];
  panels: LoadedPanelDefinition[];
  actions: LoadedActionDefinition[];
  capabilities: string[];
  backend?: LoadedBackendConfig;
}

export interface LoadedPluginResult {
  pluginDir: string;
  entryPath: string;
  plugin: LoadedPluginDefinition;
  rawPlugin: unknown;
  pluginApiVersion: string;
}

export interface LoadedPanelsResult {
  entryPath: string;
  panels: LoadedPanelDefinition[];
}

export interface BuiltPluginManifest {
  schemaVersion: 1;
  name: string;
  displayName: string;
  description?: string;
  version: string;
  pluginApiVersion: string;
  icon?: string;
  homepage?: string;
  repository?: string;
  uiEntry?: string;
  componentTypes: (Omit<
    LoadedComponentTypeDefinition,
    "rawSettings" | "workload" | "provisions"
  > & {
    workload?: JsonObject;
    provisions?: Omit<LoadedProvisionDefinition, "assets" | "rawSettings">[];
  })[];
  panels: LoadedPanelDefinition[];
  actions: LoadedActionDefinition[];
  capabilities?: string[];
  backend?: LoadedBackendConfig;
}

export interface LoadPluginArgs {
  pluginDir: string;
  entryFile?: string;
}

export interface LoadPanelsArgs {
  pluginDir: string;
  entryFile?: string;
}

export interface ResolvePluginApiVersionArgs {
  pluginDir: string;
}

export interface BuildManifestArgs {
  plugin: LoadedPluginDefinition;
  pluginApiVersion: string;
  version?: string;
  panels?: readonly LoadedPanelDefinition[];
  uiEntry?: string;
  schemaVersions?: Readonly<Record<string, number>>;
  rawPlugin?: unknown;
  pluginDir?: string;
}

export interface ValidateSettingsSchemaHintsArgs {
  componentType: string;
  settingsSchema: JsonObject;
  rawSettings?: unknown;
}

export interface PluginServerAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface PluginServerInstance {
  readonly handler: http.RequestListener;
  readonly listen: (
    port: number,
    host?: string,
  ) => Promise<PluginServerAddress>;
  readonly close: () => Promise<void>;
}

export type CreatePluginServerFn = (args: {
  readonly plugin: unknown;
  readonly token?: string;
  readonly pluginApiVersion?: string;
}) => PluginServerInstance;

export type SerializeManifestFn = (
  plugin: unknown,
  opts?: {
    readonly panels?: readonly LoadedPanelDefinition[];
    readonly uiEntry?: string;
    readonly schemaVersions?: Readonly<Record<string, number>>;
    readonly pluginApiVersion?: string;
    readonly version?: string;
  },
) => JsonObject;

export type ToManifestPanelsFn = (
  panels: readonly LoadedPanelDefinition[],
) => readonly LoadedPanelDefinition[];

export type CompileSettingsSchemaFn = (schema: unknown) => JsonObject;

export interface LoadedPluginSdk {
  pluginApiVersion?: string;
  serializeManifest?: SerializeManifestFn;
  toManifestPanels?: ToManifestPanelsFn;
  compileSettingsSchema?: CompileSettingsSchemaFn;
}

export function isValidDns1035Label(value: string, maxLength = 63): boolean {
  return (
    value.length > 0 &&
    value.length <= maxLength &&
    DNS_1035_LABEL_RE.test(value)
  );
}

export function assertDns1035Label(
  value: string,
  label: string,
  maxLength = 63,
): void {
  if (!isValidDns1035Label(value, maxLength)) {
    throw new CliError(
      `Invalid ${label} "${value}": must be a DNS-1035 label (lowercase letters, digits, '-', starting with a letter, ending with a letter or digit, max ${maxLength} chars).`,
    );
  }
}

export function assertPinnedImageRef(raw: string, label: string): void {
  if (raw.length === 0 || raw.trim() !== raw || /\s/.test(raw)) {
    throw new CliError(
      `Invalid ${label} "${raw}": must be non-empty without whitespace.`,
    );
  }
  if (raw.includes("@")) {
    const atIdx = raw.indexOf("@");
    const repo = raw.slice(0, atIdx);
    const digest = raw.slice(atIdx + 1);
    if (
      repo.length === 0 ||
      !/^[a-z0-9]+(?:[+._-][a-z0-9]+)*:[0-9a-fA-F]+$/.test(digest)
    ) {
      throw new CliError(
        `Invalid ${label} "${raw}": must be a valid digest-pinned OCI image reference.`,
      );
    }
    return;
  }
  const lastSlash = raw.lastIndexOf("/");
  const lastColon = raw.lastIndexOf(":");
  if (lastColon <= lastSlash) {
    throw new CliError(
      `Invalid ${label} "${raw}": must specify an explicit version tag or @sha256 digest.`,
    );
  }
  const namePart = raw.slice(0, lastColon);
  const tag = raw.slice(lastColon + 1);
  if (namePart.length === 0 || tag.length === 0 || tag === "latest") {
    throw new CliError(
      `Invalid ${label} "${raw}": must specify a pinned version tag (":latest" is forbidden).`,
    );
  }
}

export function assertHealthPath(raw: string, label: string): void {
  if (raw.length === 0 || !raw.startsWith("/") || /\s/.test(raw)) {
    throw new CliError(
      `Invalid ${label} "${raw}": must start with '/' and contain no whitespace.`,
    );
  }
}

export function extractMajorMinor(rawVersion: string): string | undefined {
  const cleaned = rawVersion.trim().replace(/^[\^~>=<v\s]+/, "");
  const match = /^(\d+)\.(\d+)/.exec(cleaned);
  if (!match?.[1] || !match[2]) {
    return undefined;
  }
  return `${match[1]}.${match[2]}`;
}

function resolveSdkModulePath(
  pluginDir: string,
  subpath: "" | "server",
): string | undefined {
  const root = resolve(pluginDir);
  const specifier = subpath
    ? `@moonrake/plugin/${subpath}`
    : "@moonrake/plugin";
  const distFile = subpath ? `${subpath}.js` : "index.js";

  try {
    const req = createRequire(join(root, "package.json"));
    return req.resolve(specifier);
  } catch {
    // Fall through to filesystem search.
  }

  let cursor = root;
  while (true) {
    const candidate = join(
      cursor,
      "node_modules",
      "@moonrake",
      "plugin",
      "dist",
      distFile,
    );
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  const thisFile = fileURLToPath(import.meta.url);
  const cliRoot = resolve(dirname(thisFile), "..");
  const workspaceCandidates = [
    join(cliRoot, "..", "plugin", "dist", distFile),
    join(root, "..", "plugin", "dist", distFile),
  ];
  for (const candidate of workspaceCandidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

function isCreatePluginServerFn(value: unknown): value is CreatePluginServerFn {
  return typeof value === "function";
}

function isSerializeManifestFn(value: unknown): value is SerializeManifestFn {
  return typeof value === "function";
}

function isToManifestPanelsFn(value: unknown): value is ToManifestPanelsFn {
  return typeof value === "function";
}

function isCompileSettingsSchemaFn(
  value: unknown,
): value is CompileSettingsSchemaFn {
  return typeof value === "function";
}

export async function loadPluginSdk(
  pluginDir: string,
): Promise<LoadedPluginSdk> {
  const resolved = resolveSdkModulePath(pluginDir, "");
  if (!resolved) {
    return {};
  }
  try {
    const mod: unknown = await import(pathToFileURL(resolved).href);
    if (!isRecord(mod)) {
      return {};
    }
    const sdkApiVersion = readString(mod, "PLUGIN_API_VERSION")?.trim();
    return {
      ...(sdkApiVersion && sdkApiVersion.length > 0
        ? { pluginApiVersion: sdkApiVersion }
        : {}),
      ...(isSerializeManifestFn(mod["serializeManifest"])
        ? { serializeManifest: mod["serializeManifest"] }
        : {}),
      ...(isToManifestPanelsFn(mod["toManifestPanels"])
        ? { toManifestPanels: mod["toManifestPanels"] }
        : {}),
      ...(isCompileSettingsSchemaFn(mod["compileSettingsSchema"])
        ? { compileSettingsSchema: mod["compileSettingsSchema"] }
        : {}),
    };
  } catch {
    return {};
  }
}

export async function loadCreatePluginServer(
  pluginDir: string,
): Promise<CreatePluginServerFn> {
  const resolved = resolveSdkModulePath(pluginDir, "server");
  if (!resolved) {
    throw new CliError(
      `Could not resolve "@moonrake/plugin/server" from "${pluginDir}". Install "@moonrake/plugin" first.`,
    );
  }
  let mod: unknown;
  try {
    mod = await import(pathToFileURL(resolved).href);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(
      `Failed to import "@moonrake/plugin/server" from "${resolved}": ${message}`,
    );
  }
  if (!isRecord(mod) || !isCreatePluginServerFn(mod["createPluginServer"])) {
    throw new CliError(
      `Module "${resolved}" does not export "createPluginServer".`,
    );
  }
  return mod["createPluginServer"];
}

export function resolvePluginApiVersion(
  _args: ResolvePluginApiVersionArgs,
): string {
  return DEFAULT_PLUGIN_API_VERSION;
}

export function resolvePluginEntry(
  pluginDir: string,
  entryFile?: string,
  preferDist = false,
): string {
  const root = resolve(pluginDir);
  if (entryFile) {
    const abs = resolve(root, entryFile);
    if (!existsSync(abs)) {
      throw new CliError(`Plugin entry file not found: "${abs}".`);
    }
    return abs;
  }

  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (isRecord(parsed)) {
        const moonrakeMeta = parsed["moonrake"];
        if (isRecord(moonrakeMeta)) {
          const entry = readString(moonrakeMeta, "entry");
          if (entry) {
            const abs = resolve(root, entry);
            if (existsSync(abs)) {
              return abs;
            }
          }
        }
      }
    } catch {
      // Ignore package.json parse errors and try default entry paths.
    }
  }

  const candidates = preferDist
    ? [
        "dist/plugin.js",
        "src/plugin.ts",
        "plugin.ts",
        "src/plugin.mts",
        "src/plugin.js",
        "src/plugin.mjs",
        "plugin.js",
      ]
    : [
        "src/plugin.ts",
        "src/plugin.mts",
        "src/plugin.js",
        "src/plugin.mjs",
        "dist/plugin.js",
        "plugin.ts",
        "plugin.js",
      ];
  for (const rel of candidates) {
    const abs = join(root, rel);
    if (existsSync(abs)) {
      return abs;
    }
  }

  throw new CliError(
    `Could not find a plugin definition in "${root}". Expected src/plugin.ts (or dist/plugin.js / plugin.ts).`,
  );
}

export function resolvePanelsEntry(
  pluginDir: string,
  entryFile?: string,
): string | undefined {
  const root = resolve(pluginDir);
  if (entryFile) {
    const abs = resolve(root, entryFile);
    if (!existsSync(abs)) {
      throw new CliError(`Panels entry file not found: "${abs}".`);
    }
    return abs;
  }

  const candidates = [
    "src/panels.ts",
    "src/panels.tsx",
    "src/panels.mts",
    "src/panels.js",
    "src/panels.mjs",
  ];
  for (const rel of candidates) {
    const abs = join(root, rel);
    if (existsSync(abs)) {
      return abs;
    }
  }
  return undefined;
}

function isStandardJsonSchemaLike(value: unknown): value is {
  readonly "~standard": {
    readonly version: 1;
    readonly jsonSchema: {
      readonly input: (opts: { target: string }) => JsonObject;
      readonly output: (opts: { target: string }) => JsonObject;
    };
  };
} {
  if (!isRecord(value)) return false;
  const std = value["~standard"];
  if (!isRecord(std) || std["version"] !== 1) return false;
  const js = std["jsonSchema"];
  return (
    isRecord(js) &&
    typeof js["input"] === "function" &&
    typeof js["output"] === "function"
  );
}

function compileStandardSchemaInline(
  schema: unknown,
  direction: "input" | "output",
): JsonObject | undefined {
  if (!isStandardJsonSchemaLike(schema)) {
    return isRecord(schema) ? schema : undefined;
  }
  const compiled =
    direction === "input"
      ? schema["~standard"].jsonSchema.input({ target: "draft-2020-12" })
      : schema["~standard"].jsonSchema.output({ target: "draft-2020-12" });
  return {
    ...compiled,
    $schema:
      typeof compiled["$schema"] === "string"
        ? compiled["$schema"]
        : "https://json-schema.org/draft/2020-12/schema",
  };
}

function parseSettingsSchema(
  rawComponentType: JsonObject,
  compileSettings?: CompileSettingsSchemaFn,
): JsonObject {
  if (isRecord(rawComponentType["settingsJsonSchema"])) {
    return rawComponentType["settingsJsonSchema"];
  }
  const settings = rawComponentType["settings"];
  if (isRecord(settings) && isRecord(settings["jsonSchema"])) {
    return settings["jsonSchema"];
  }
  if (isRecord(rawComponentType["settingsSchema"])) {
    return rawComponentType["settingsSchema"];
  }
  if (settings !== undefined) {
    if (compileSettings) {
      return compileSettings(settings);
    }
    const compiled = compileStandardSchemaInline(settings, "output");
    if (compiled) {
      return compiled;
    }
  }
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {},
  };
}

function parseOutputs(raw: unknown): LoadedOutputDefinition[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: LoadedOutputDefinition[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const name = readString(item, "name");
    if (!name) {
      continue;
    }
    const value = readString(item, "value");
    const description = readString(item, "description");
    const sensitive = readBoolean(item, "sensitive");
    let backends: Record<string, JsonObject> | undefined;
    const rawBackends = item["backends"];
    if (isRecord(rawBackends)) {
      const parsedBackends: Record<string, JsonObject> = {};
      for (const [rt, ref] of Object.entries(rawBackends)) {
        if (isRecord(ref)) {
          parsedBackends[rt] = ref;
        }
      }
      if (Object.keys(parsedBackends).length > 0) {
        backends = parsedBackends;
      }
    }
    out.push({
      name,
      ...(value !== undefined ? { value } : {}),
      ...(backends !== undefined ? { backends } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(sensitive !== undefined ? { sensitive } : {}),
    });
  }
  return out;
}

function parseRuntimeAssets(raw: unknown): LoadedRuntimeAssetSource[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: LoadedRuntimeAssetSource[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const kind = readString(item, "kind");
    const dest = readString(item, "dest");
    if (!kind || !dest) {
      continue;
    }
    if (kind === "file" || kind === "dir") {
      const assetPath = readString(item, "path");
      if (assetPath) {
        out.push({ kind, path: assetPath, dest });
      }
    } else if (kind === "helm-remote") {
      const chart = readString(item, "chart");
      const version = readString(item, "version");
      const repo = readString(item, "repo");
      if (chart && version) {
        out.push({
          kind: "helm-remote",
          chart,
          ...(repo !== undefined ? { repo } : {}),
          version,
          dest,
        });
      }
    }
  }
  return out;
}

function parseProvisions(
  raw: unknown,
  compileSettings?: CompileSettingsSchemaFn,
): LoadedProvisionDefinition[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: LoadedProvisionDefinition[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const id = readString(item, "id");
    const displayName = readString(item, "displayName");
    const description = readString(item, "description");
    const runtime = readString(item, "runtime");
    const workload = isRecord(item["workload"]) ? item["workload"] : undefined;
    const resource = isRecord(item["resource"]) ? item["resource"] : undefined;
    const config = isRecord(item["config"]) ? item["config"] : undefined;
    const hasOwnSettings =
      item["settings"] !== undefined || isRecord(item["settingsSchema"]);
    const settingsSchema = hasOwnSettings
      ? parseSettingsSchema(item, compileSettings)
      : undefined;
    const outputs = parseOutputs(item["outputs"]);
    const assets = parseRuntimeAssets(item["assets"]);
    out.push({
      ...(id !== undefined ? { id } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(runtime !== undefined ? { runtime } : {}),
      ...(workload !== undefined ? { workload } : {}),
      ...(resource !== undefined ? { resource } : {}),
      ...(config !== undefined ? { config } : {}),
      ...(settingsSchema !== undefined ? { settingsSchema } : {}),
      ...(item["settings"] !== undefined
        ? { rawSettings: item["settings"] }
        : {}),
      ...(outputs.length > 0 ? { outputs } : {}),
      ...(assets.length > 0 ? { assets } : {}),
    });
  }
  return out;
}

function parseCapabilities(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const caps: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      caps.push(item);
    }
  }
  return caps;
}

function parsePanelsArray(raw: unknown): LoadedPanelDefinition[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const panels: LoadedPanelDefinition[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const id = readString(item, "id") ?? "";
    const title = readString(item, "title") ?? "";
    const icon = readString(item, "icon");
    const ctList = readStringArray(item, "componentTypes") ?? [];
    panels.push({
      id,
      title,
      ...(icon !== undefined ? { icon } : {}),
      componentTypes: ctList,
    });
  }
  return panels;
}

export function isSdkPluginDefinition(value: unknown): value is JsonObject {
  return (
    isRecord(value) &&
    typeof value["name"] === "string" &&
    typeof value["displayName"] === "string" &&
    typeof value["version"] === "string" &&
    Array.isArray(value["resolvedComponents"]) &&
    Array.isArray(value["resolvedActions"])
  );
}

function parsePluginObject(
  raw: unknown,
  entryPath: string,
  compileSettings?: CompileSettingsSchemaFn,
): LoadedPluginDefinition {
  if (!isRecord(raw)) {
    throw new CliError(
      `Plugin module "${entryPath}" must export a plugin definition (default export or named "plugin" export).`,
    );
  }

  const name = readString(raw, "name");
  const displayName = readString(raw, "displayName");
  const version = readString(raw, "version");
  if (!name || !displayName || !version) {
    throw new CliError(
      `Plugin definition in "${entryPath}" must include "name", "displayName", and "version".`,
    );
  }

  const componentTypes: LoadedComponentTypeDefinition[] = [];
  const rawComponentTypes = Array.isArray(raw["resolvedComponents"])
    ? raw["resolvedComponents"]
    : raw["componentTypes"];
  if (Array.isArray(rawComponentTypes)) {
    for (const item of rawComponentTypes) {
      if (!isRecord(item)) {
        continue;
      }
      const id = readString(item, "id") ?? "";
      const ctDisplayName = readString(item, "displayName") ?? id;
      const description = readString(item, "description");
      const icon = readString(item, "icon");
      const schemaVersion = readNumber(item, "schemaVersion") ?? 1;
      const rawWorkload = item["workload"];
      const workload = isRecord(rawWorkload) ? rawWorkload : undefined;
      const provisions = parseProvisions(item["provisions"], compileSettings);
      componentTypes.push({
        id,
        displayName: ctDisplayName,
        ...(description !== undefined ? { description } : {}),
        ...(icon !== undefined ? { icon } : {}),
        schemaVersion,
        ...(workload !== undefined ? { workload } : {}),
        ...(provisions.length > 0 ? { provisions } : {}),
        settingsSchema: parseSettingsSchema(item, compileSettings),
        ...(item["settings"] !== undefined
          ? { rawSettings: item["settings"] }
          : {}),
        outputs: parseOutputs(item["outputs"]),
      });
    }
  }

  const panels = parsePanelsArray(raw["panels"]);

  const actions: LoadedActionDefinition[] = [];
  const rawActions = Array.isArray(raw["resolvedActions"])
    ? raw["resolvedActions"]
    : raw["actions"];
  if (Array.isArray(rawActions)) {
    for (const item of rawActions) {
      if (!isRecord(item)) {
        continue;
      }
      const id = readString(item, "id") ?? "";
      const actionDisplayName = readString(item, "displayName") ?? id;
      const description = readString(item, "description");
      const ctList = readStringArray(item, "componentTypes") ?? [];
      const role = readString(item, "role") ?? "viewer";
      const mutating = readBoolean(item, "mutating") ?? false;
      const streaming = readBoolean(item, "streaming") ?? false;
      const inputSchema =
        item["inputSchema"] !== undefined
          ? compileStandardSchemaInline(item["inputSchema"], "input")
          : undefined;
      const outputSchema =
        item["outputSchema"] !== undefined
          ? compileStandardSchemaInline(item["outputSchema"], "output")
          : undefined;
      actions.push({
        id,
        displayName: actionDisplayName,
        ...(description !== undefined ? { description } : {}),
        componentTypes: ctList,
        role,
        mutating,
        streaming,
        ...(inputSchema ? { inputSchema } : {}),
        ...(outputSchema ? { outputSchema } : {}),
      });
    }
  }

  const capabilities = parseCapabilities(raw["capabilities"]);

  let backend: LoadedBackendConfig | undefined;
  const rawBackend = raw["backend"];
  if (isRecord(rawBackend)) {
    const image = readString(rawBackend, "image");
    const port = readNumber(rawBackend, "port");
    const healthPath = readString(rawBackend, "healthPath");
    backend = {
      ...(image !== undefined ? { image } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(healthPath !== undefined ? { healthPath } : {}),
    };
  }

  const description = readString(raw, "description");
  const icon = readString(raw, "icon");
  const homepage = readString(raw, "homepage");
  const repository = readString(raw, "repository");

  return {
    name,
    displayName,
    ...(description !== undefined ? { description } : {}),
    version,
    ...(icon !== undefined ? { icon } : {}),
    ...(homepage !== undefined ? { homepage } : {}),
    ...(repository !== undefined ? { repository } : {}),
    componentTypes,
    panels,
    actions,
    capabilities,
    ...(backend ? { backend } : {}),
  };
}

let importCounter = 0;

export async function loadPlugin(
  args: LoadPluginArgs,
): Promise<LoadedPluginResult> {
  const pluginDir = resolve(args.pluginDir);
  const entryPath = resolvePluginEntry(pluginDir, args.entryFile);

  importCounter += 1;
  const importUrl = `${pathToFileURL(entryPath).href}?t=${Date.now()}-${importCounter}`;

  let mod: unknown;
  try {
    mod = await import(importUrl);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(`Failed to load plugin from "${entryPath}": ${message}`);
  }

  let candidate: unknown;
  if (isRecord(mod)) {
    candidate = mod["default"] ?? mod["plugin"];
  }
  const sdk = await loadPluginSdk(pluginDir);
  const plugin = parsePluginObject(
    candidate,
    entryPath,
    sdk.compileSettingsSchema,
  );
  const pluginApiVersion =
    sdk.pluginApiVersion ?? resolvePluginApiVersion({ pluginDir });

  return {
    pluginDir,
    entryPath,
    plugin,
    rawPlugin: candidate,
    pluginApiVersion,
  };
}

export async function loadPanels(
  args: LoadPanelsArgs,
): Promise<LoadedPanelsResult | undefined> {
  const pluginDir = resolve(args.pluginDir);
  const entryPath = resolvePanelsEntry(pluginDir, args.entryFile);
  if (!entryPath) {
    return undefined;
  }

  importCounter += 1;
  const importUrl = `${pathToFileURL(entryPath).href}?t=${Date.now()}-${importCounter}`;

  let mod: unknown;
  try {
    mod = await import(importUrl);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(`Failed to load panels from "${entryPath}": ${message}`);
  }

  let rawPanels: unknown;
  if (isRecord(mod)) {
    rawPanels = mod["default"] ?? mod["panels"];
  }
  if (!Array.isArray(rawPanels)) {
    throw new CliError(
      `Panels module "${entryPath}" must export an array created with definePanels(...) (default export or named "panels" export).`,
    );
  }

  const parsed = parsePanelsArray(rawPanels);
  const sdk = await loadPluginSdk(pluginDir);
  const normalized = sdk.toManifestPanels
    ? [...sdk.toManifestPanels(parsed)]
    : parsed;

  return {
    entryPath,
    panels: normalized,
  };
}

function validateHintsObject(
  hints: JsonObject,
  componentType: string,
  fieldPath: string,
): void {
  if ("widget" in hints && hints["widget"] !== undefined) {
    const widget = hints["widget"];
    if (typeof widget !== "string" || !VALID_MOONRAKE_WIDGETS.has(widget)) {
      throw new CliError(
        `Invalid Moonrake UI hint widget "${String(widget)}" on component type "${componentType}" field "${fieldPath}". Valid widgets: ${[...VALID_MOONRAKE_WIDGETS].join(", ")}.`,
      );
    }
  }
  if ("scope" in hints && hints["scope"] !== undefined) {
    const scope = hints["scope"];
    if (typeof scope !== "string" || !VALID_MOONRAKE_SCOPES.has(scope)) {
      throw new CliError(
        `Invalid Moonrake UI hint scope "${String(scope)}" on component type "${componentType}" field "${fieldPath}". Valid scopes: ${[...VALID_MOONRAKE_SCOPES].join(", ")}.`,
      );
    }
  }
  if ("language" in hints && hints["language"] !== undefined) {
    const language = hints["language"];
    if (
      typeof language !== "string" ||
      !VALID_MOONRAKE_LANGUAGES.has(language)
    ) {
      throw new CliError(
        `Invalid Moonrake UI hint language "${String(language)}" on component type "${componentType}" field "${fieldPath}". Valid languages: ${[...VALID_MOONRAKE_LANGUAGES].join(", ")}.`,
      );
    }
  }
}

function walkSchemaForHints(
  node: unknown,
  componentType: string,
  prefix: string,
): void {
  if (!isRecord(node)) {
    return;
  }

  if (prefix.length > 0) {
    validateHintsObject(node, componentType, prefix);
    const xMoonrake = node["x-moonrake"];
    if (xMoonrake !== undefined) {
      if (!isRecord(xMoonrake)) {
        throw new CliError(
          `Invalid "x-moonrake" hint on component type "${componentType}" field "${prefix}": expected an object.`,
        );
      }
      validateHintsObject(xMoonrake, componentType, prefix);
    }
  }

  const props = node["properties"];
  if (isRecord(props)) {
    for (const [key, child] of Object.entries(props)) {
      const nextPath = prefix.length > 0 ? `${prefix}.${key}` : key;
      walkSchemaForHints(child, componentType, nextPath);
    }
  }

  if (isRecord(node["items"])) {
    walkSchemaForHints(node["items"], componentType, `${prefix}[]`);
  }

  if (isRecord(node["additionalProperties"])) {
    walkSchemaForHints(
      node["additionalProperties"],
      componentType,
      `${prefix}.*`,
    );
  }
}

export function validateSettingsSchemaHints(
  args: ValidateSettingsSchemaHintsArgs,
): void {
  walkSchemaForHints(args.settingsSchema, args.componentType, "");
  if (args.rawSettings !== undefined) {
    if (isStandardJsonSchemaLike(args.rawSettings)) {
      const rawJson = args.rawSettings["~standard"].jsonSchema.output({
        target: "draft-2020-12",
      });
      walkSchemaForHints(rawJson, args.componentType, "");
    } else if (isRecord(args.rawSettings)) {
      if (isRecord(args.rawSettings["jsonSchema"])) {
        walkSchemaForHints(
          args.rawSettings["jsonSchema"],
          args.componentType,
          "",
        );
      } else {
        walkSchemaForHints(args.rawSettings, args.componentType, "");
      }
    }
  }
}

function assertComponentTypeTarget(
  target: string,
  localIds: ReadonlySet<string>,
  ownerLabel: string,
): void {
  if (target === "*") {
    return;
  }
  const slashIdx = target.indexOf("/");
  if (slashIdx !== -1) {
    const pluginName = target.slice(0, slashIdx);
    const componentTypeId = target.slice(slashIdx + 1);
    if (componentTypeId.includes("/")) {
      throw new CliError(
        `Invalid componentType target "${target}" on ${ownerLabel}.`,
      );
    }
    assertDns1035Label(pluginName, `${ownerLabel} target plugin`, 47);
    assertDns1035Label(componentTypeId, `${ownerLabel} target componentType`);
    return;
  }
  assertDns1035Label(target, `${ownerLabel} target componentType`);
  if (!localIds.has(target)) {
    throw new CliError(
      `Unknown local componentType "${target}" on ${ownerLabel}.`,
    );
  }
}

function assertRelativeUiEntry(entry: string): string {
  if (
    entry.length === 0 ||
    entry.trim() !== entry ||
    entry.includes("\0") ||
    entry.includes("\\") ||
    entry.startsWith("/")
  ) {
    throw new CliError(
      `Invalid plugin uiEntry "${entry}": must be a safe relative path.`,
    );
  }
  const segments = entry.split("/");
  if (segments.includes("..") || segments.includes(".")) {
    throw new CliError(
      `Invalid plugin uiEntry "${entry}": must be a safe relative path.`,
    );
  }
  return entry;
}

export function assertSemver(raw: string, label: string): void {
  if (!SEMVER_RE.test(raw)) {
    throw new CliError(
      `Invalid ${label} "${raw}": must be a valid semantic version.`,
    );
  }
}

export function buildPluginManifest(
  args: BuildManifestArgs,
): BuiltPluginManifest {
  const { plugin, pluginApiVersion } = args;
  const version = args.version ?? plugin.version;

  assertDns1035Label(plugin.name, "plugin name", 47);
  if (plugin.displayName.trim().length === 0) {
    throw new CliError("Plugin displayName must be non-empty.");
  }
  assertSemver(version, "plugin version");
  if (pluginApiVersion.trim().length === 0) {
    throw new CliError("pluginApiVersion must be non-empty.");
  }

  const normalizedUiEntry =
    args.uiEntry !== undefined
      ? assertRelativeUiEntry(args.uiEntry)
      : undefined;

  const componentTypeIds = new Set<string>();
  const componentTypes: BuiltPluginManifest["componentTypes"] = [];
  for (const ct of plugin.componentTypes) {
    assertDns1035Label(ct.id, "componentType id");
    if (componentTypeIds.has(ct.id)) {
      throw new CliError(`Duplicate componentType id "${ct.id}".`);
    }
    componentTypeIds.add(ct.id);
    const resolvedVersion =
      args.schemaVersions?.[ct.id] ?? ct.schemaVersion ?? 1;
    if (!Number.isInteger(resolvedVersion) || resolvedVersion < 1) {
      throw new CliError(
        `componentType "${ct.id}" schemaVersion must be a positive integer.`,
      );
    }
    const hasProvisions =
      ct.provisions !== undefined && ct.provisions.length > 0;
    if (!hasProvisions && !ct.workload) {
      throw new CliError(
        `componentType "${ct.id}" requires either workload or provisions.`,
      );
    }
    if (!hasProvisions && ct.workload) {
      const workloadKind = readString(ct.workload, "kind");
      if (!workloadKind || !VALID_WORKLOAD_KINDS.has(workloadKind)) {
        throw new CliError(
          `componentType "${ct.id}" workload.kind must be "stateless" or "stateful".`,
        );
      }
      const workloadImage = readString(ct.workload, "image");
      if (!workloadImage || workloadImage.trim().length === 0) {
        throw new CliError(
          `componentType "${ct.id}" workload.image must be non-empty.`,
        );
      }
    }
    const outputNames = new Set<string>();
    for (const out of ct.outputs) {
      if (out.name.trim().length === 0) {
        throw new CliError(
          `componentType "${ct.id}" output name must be non-empty.`,
        );
      }
      if (outputNames.has(out.name)) {
        throw new CliError(
          `Duplicate output name "${out.name}" in componentType "${ct.id}".`,
        );
      }
      const hasValue =
        typeof out.value === "string" && out.value.trim().length > 0;
      const hasBackends =
        out.backends !== undefined && Object.keys(out.backends).length > 0;
      if (!hasValue && !hasBackends) {
        throw new CliError(
          `componentType "${ct.id}" output "${out.name}" value must be non-empty (or specify backends).`,
        );
      }
      outputNames.add(out.name);
    }
    if (hasProvisions) {
      for (const prov of ct.provisions ?? []) {
        if (prov.runtime !== undefined) {
          assertDns1035Label(prov.runtime, "provision runtime");
        }
      }
    }
    const serializedProvisions = hasProvisions
      ? ct.provisions?.map(
          ({ assets: _assets, rawSettings: _rawSettings, ...rest }) => ({
            ...rest,
          }),
        )
      : undefined;
    componentTypes.push({
      id: ct.id,
      displayName: ct.displayName,
      ...(ct.description !== undefined ? { description: ct.description } : {}),
      ...(ct.icon !== undefined ? { icon: ct.icon } : {}),
      schemaVersion: resolvedVersion,
      ...(serializedProvisions !== undefined
        ? { provisions: serializedProvisions }
        : ct.workload !== undefined
          ? { workload: ct.workload }
          : {}),
      settingsSchema: ct.settingsSchema,
      outputs: ct.outputs.map((o) => ({ ...o })),
    });
  }

  const actionIds = new Set<string>();
  for (const action of plugin.actions) {
    assertDns1035Label(action.id, "action id");
    if (actionIds.has(action.id)) {
      throw new CliError(`Duplicate action id "${action.id}".`);
    }
    actionIds.add(action.id);
    if (!VALID_ROLES.has(action.role)) {
      throw new CliError(
        `Invalid role "${action.role}" on action "${action.id}".`,
      );
    }
    if (action.componentTypes.length === 0) {
      throw new CliError(
        `Action "${action.id}" must target at least one componentType.`,
      );
    }
    for (const target of action.componentTypes) {
      assertComponentTypeTarget(
        target,
        componentTypeIds,
        `action "${action.id}"`,
      );
    }
  }

  const sourcePanels = args.panels ?? plugin.panels;
  const panelIds = new Set<string>();
  const panels: LoadedPanelDefinition[] = [];
  for (const panel of sourcePanels) {
    assertDns1035Label(panel.id, "panel id");
    if (panelIds.has(panel.id)) {
      throw new CliError(`Duplicate panel id "${panel.id}".`);
    }
    panelIds.add(panel.id);
    if (panel.title.trim().length === 0) {
      throw new CliError(`Panel "${panel.id}" title must be non-empty.`);
    }
    if (panel.componentTypes.length === 0) {
      throw new CliError(
        `Panel "${panel.id}" must target at least one componentType.`,
      );
    }
    for (const target of panel.componentTypes) {
      assertComponentTypeTarget(
        target,
        componentTypeIds,
        `panel "${panel.id}"`,
      );
    }
    panels.push({
      id: panel.id,
      title: panel.title,
      ...(panel.icon !== undefined ? { icon: panel.icon } : {}),
      componentTypes: [...panel.componentTypes],
    });
  }

  if (panels.length > 0 && !normalizedUiEntry) {
    throw new CliError(
      'Plugin manifest requires "uiEntry" when panels are declared.',
    );
  }

  const seenCapabilities = new Set<string>();
  for (let i = 0; i < plugin.capabilities.length; i++) {
    const cap = plugin.capabilities[i];
    if (!cap || !VALID_CAPABILITIES.has(cap)) {
      throw new CliError(
        `Invalid capability "${String(cap)}" at capabilities[${i}]: expected one of ${[...VALID_CAPABILITIES].join(", ")}.`,
      );
    }
    if (seenCapabilities.has(cap)) {
      throw new CliError(
        `Duplicate capability "${cap}" in plugin capabilities.`,
      );
    }
    seenCapabilities.add(cap);
  }

  let normalizedBackend: LoadedBackendConfig | undefined;
  if (plugin.backend) {
    if (plugin.backend.image !== undefined) {
      assertPinnedImageRef(plugin.backend.image, "plugin backend.image");
    }
    if (
      plugin.backend.port !== undefined &&
      (!Number.isInteger(plugin.backend.port) ||
        plugin.backend.port < 1 ||
        plugin.backend.port > 65535)
    ) {
      throw new CliError(
        `Invalid plugin backend.port "${plugin.backend.port}".`,
      );
    }
    if (plugin.backend.healthPath !== undefined) {
      assertHealthPath(plugin.backend.healthPath, "plugin backend.healthPath");
    }
    normalizedBackend = {
      ...(plugin.backend.image !== undefined
        ? { image: plugin.backend.image }
        : {}),
      port: plugin.backend.port ?? 8080,
      healthPath: plugin.backend.healthPath ?? "/healthz",
    };
  }

  const capabilitiesCopy =
    plugin.capabilities.length > 0 ? [...plugin.capabilities] : undefined;

  return {
    schemaVersion: 1,
    name: plugin.name,
    displayName: plugin.displayName,
    ...(plugin.description !== undefined
      ? { description: plugin.description }
      : {}),
    version,
    pluginApiVersion,
    ...(plugin.icon !== undefined ? { icon: plugin.icon } : {}),
    ...(plugin.homepage !== undefined ? { homepage: plugin.homepage } : {}),
    ...(plugin.repository !== undefined
      ? { repository: plugin.repository }
      : {}),
    ...(normalizedUiEntry !== undefined ? { uiEntry: normalizedUiEntry } : {}),
    componentTypes,
    panels,
    actions: plugin.actions.map((action) => ({ ...action })),
    ...(capabilitiesCopy ? { capabilities: capabilitiesCopy } : {}),
    ...(normalizedBackend ? { backend: normalizedBackend } : {}),
  };
}

export async function serializePluginManifest(
  args: BuildManifestArgs,
): Promise<JsonObject> {
  if (args.version !== undefined) {
    assertSemver(args.version, "plugin version");
  }
  if (args.pluginDir && isSdkPluginDefinition(args.rawPlugin)) {
    const sdk = await loadPluginSdk(args.pluginDir);
    if (sdk.serializeManifest) {
      try {
        const serialized = sdk.serializeManifest(args.rawPlugin, {
          panels: args.panels ?? [],
          ...(args.uiEntry !== undefined ? { uiEntry: args.uiEntry } : {}),
          ...(args.schemaVersions !== undefined
            ? { schemaVersions: args.schemaVersions }
            : {}),
          ...(args.version !== undefined ? { version: args.version } : {}),
          pluginApiVersion: args.pluginApiVersion,
        });
        return args.version !== undefined
          ? { ...serialized, version: args.version }
          : serialized;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new CliError(message);
      }
    }
  }
  const built = buildPluginManifest(args);
  return { ...built };
}

export const pluginLoader = {
  isValidDns1035Label,
  assertDns1035Label,
  assertSemver,
  assertPinnedImageRef,
  assertHealthPath,
  extractMajorMinor,
  resolvePluginApiVersion,
  resolvePluginEntry,
  resolvePanelsEntry,
  loadPluginSdk,
  loadCreatePluginServer,
  loadPlugin,
  loadPanels,
  isSdkPluginDefinition,
  validateSettingsSchemaHints,
  buildPluginManifest,
  serializePluginManifest,
};
