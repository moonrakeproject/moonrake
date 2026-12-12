import { existsSync, readFileSync } from "node:fs";
import type * as http from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CliError,
  isRecord,
  type JsonObject,
  type PluginPolicyRule,
  readBoolean,
  readNumber,
  readString,
  readStringArray,
} from "./types.ts";

export const DNS_1035_LABEL_RE = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const VALID_ROLES: ReadonlySet<string> = new Set([
  "viewer",
  "deployer",
  "editor",
  "admin",
]);
const FORBIDDEN_API_GROUPS: ReadonlySet<string> = new Set([
  "rbac.authorization.k8s.io",
  "admissionregistration.k8s.io",
  "certificates.k8s.io",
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
  description?: string;
  sensitive: boolean;
  source: unknown;
}

export interface LoadedComponentTypeDefinition {
  id: string;
  displayName: string;
  description?: string;
  icon?: string;
  schemaVersion: number;
  chart: string;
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
  permissions: PluginPolicyRule[];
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
  componentTypes: Omit<LoadedComponentTypeDefinition, "rawSettings">[];
  panels: LoadedPanelDefinition[];
  actions: LoadedActionDefinition[];
  permissions?: PluginPolicyRule[];
  declaredPermissions?: PluginPolicyRule[];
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
  },
) => JsonObject;

export type ToManifestPanelsFn = (
  panels: readonly LoadedPanelDefinition[],
) => readonly LoadedPanelDefinition[];

export type CompileSettingsSchemaFn = (schema: unknown) => JsonObject;

export interface LoadedPluginSdk {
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

export function extractMajorMinor(rawVersion: string): string | undefined {
  const cleaned = rawVersion.trim().replace(/^[\^~>=<v\s]+/, "");
  const match = /^(\d+)\.(\d+)/.exec(cleaned);
  if (!match?.[1] || !match[2]) {
    return undefined;
  }
  return `${match[1]}.${match[2]}`;
}

function readPackageVersion(pkgJsonPath: string): string | undefined {
  if (!existsSync(pkgJsonPath)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    if (isRecord(parsed)) {
      return readString(parsed, "version");
    }
  } catch {
    return undefined;
  }
  return undefined;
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
    return {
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
  args: ResolvePluginApiVersionArgs,
): string {
  const pluginDir = resolve(args.pluginDir);

  // 1. Try Node module resolution from the plugin directory.
  try {
    const req = createRequire(join(pluginDir, "package.json"));
    const resolvedPkg = req.resolve("@moonrake/plugin/package.json");
    const ver = readPackageVersion(resolvedPkg);
    const majorMinor = ver ? extractMajorMinor(ver) : undefined;
    if (majorMinor) {
      return majorMinor;
    }
  } catch {
    // Fall through to filesystem search.
  }

  // 2. Walk up parent directories checking node_modules/@moonrake/plugin/package.json.
  let cursor = pluginDir;
  while (true) {
    const candidate = join(
      cursor,
      "node_modules",
      "@moonrake",
      "plugin",
      "package.json",
    );
    const ver = readPackageVersion(candidate);
    const majorMinor = ver ? extractMajorMinor(ver) : undefined;
    if (majorMinor) {
      return majorMinor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  // 3. Check sibling workspace packages/plugin/package.json relative to @moonrake/cli.
  const thisFile = fileURLToPath(import.meta.url);
  const cliRoot = resolve(dirname(thisFile), "..");
  const workspaceCandidates = [
    join(cliRoot, "..", "plugin", "package.json"),
    join(pluginDir, "..", "plugin", "package.json"),
  ];
  for (const candidate of workspaceCandidates) {
    const ver = readPackageVersion(candidate);
    const majorMinor = ver ? extractMajorMinor(ver) : undefined;
    if (majorMinor) {
      return majorMinor;
    }
  }

  // 4. Fallback to the plugin's own package.json dependency range on @moonrake/plugin.
  const pluginPkgPath = join(pluginDir, "package.json");
  if (existsSync(pluginPkgPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(pluginPkgPath, "utf8"));
      if (isRecord(parsed)) {
        const deps = isRecord(parsed["dependencies"])
          ? parsed["dependencies"]
          : undefined;
        const peerDeps = isRecord(parsed["peerDependencies"])
          ? parsed["peerDependencies"]
          : undefined;
        const devDeps = isRecord(parsed["devDependencies"])
          ? parsed["devDependencies"]
          : undefined;
        const depRange =
          (deps ? readString(deps, "@moonrake/plugin") : undefined) ??
          (peerDeps ? readString(peerDeps, "@moonrake/plugin") : undefined) ??
          (devDeps ? readString(devDeps, "@moonrake/plugin") : undefined);
        const majorMinor = depRange ? extractMajorMinor(depRange) : undefined;
        if (majorMinor) {
          return majorMinor;
        }
      }
    } catch {
      // Ignore malformed package.json here; will raise error below.
    }
  }

  throw new CliError(
    `Unable to determine pluginApiVersion: could not locate "@moonrake/plugin" package.json from "${pluginDir}". Install "@moonrake/plugin" first.`,
  );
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
    const description = readString(item, "description");
    const sensitive = readBoolean(item, "sensitive") ?? false;
    out.push({
      name,
      ...(description !== undefined ? { description } : {}),
      sensitive,
      source: item["source"],
    });
  }
  return out;
}

function parsePermissions(raw: unknown): PluginPolicyRule[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const rules: PluginPolicyRule[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const apiGroups = readStringArray(item, "apiGroups") ?? [];
    const resources = readStringArray(item, "resources") ?? [];
    const verbs = readStringArray(item, "verbs") ?? [];
    const resourceNames = readStringArray(item, "resourceNames");
    rules.push({
      apiGroups,
      resources,
      verbs,
      ...(resourceNames && resourceNames.length > 0 ? { resourceNames } : {}),
    });
  }
  return rules;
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
      const chart = readString(item, "chart") ?? "";
      componentTypes.push({
        id,
        displayName: ctDisplayName,
        ...(description !== undefined ? { description } : {}),
        ...(icon !== undefined ? { icon } : {}),
        schemaVersion,
        chart,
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

  const permissions = parsePermissions(
    raw["permissions"] ?? raw["declaredPermissions"],
  );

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
    permissions,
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
  const pluginApiVersion = resolvePluginApiVersion({ pluginDir });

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
  const trimmed = entry.trim().replace(/\\/g, "/");
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("/") ||
    trimmed.split("/").includes("..")
  ) {
    throw new CliError(
      `Invalid plugin uiEntry "${entry}": must be a safe relative path.`,
    );
  }
  return trimmed;
}

export function buildPluginManifest(
  args: BuildManifestArgs,
): BuiltPluginManifest {
  const { plugin, pluginApiVersion } = args;

  assertDns1035Label(plugin.name, "plugin name", 47);
  if (plugin.displayName.trim().length === 0) {
    throw new CliError("Plugin displayName must be non-empty.");
  }
  if (!SEMVER_RE.test(plugin.version)) {
    throw new CliError(
      `Invalid plugin version "${plugin.version}": must be a valid semantic version.`,
    );
  }
  if (pluginApiVersion.trim().length === 0) {
    throw new CliError("pluginApiVersion must be non-empty.");
  }

  const normalizedUiEntry =
    args.uiEntry !== undefined
      ? assertRelativeUiEntry(args.uiEntry)
      : undefined;

  const componentTypeIds = new Set<string>();
  const componentTypes: Omit<LoadedComponentTypeDefinition, "rawSettings">[] =
    [];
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
    if (ct.chart.trim().length === 0) {
      throw new CliError(`componentType "${ct.id}" chart must be non-empty.`);
    }
    componentTypes.push({
      id: ct.id,
      displayName: ct.displayName,
      ...(ct.description !== undefined ? { description: ct.description } : {}),
      ...(ct.icon !== undefined ? { icon: ct.icon } : {}),
      schemaVersion: resolvedVersion,
      chart: ct.chart,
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

  for (let i = 0; i < plugin.permissions.length; i++) {
    const rule = plugin.permissions[i];
    if (!rule) {
      continue;
    }
    for (const group of rule.apiGroups) {
      if (group.includes("*") || FORBIDDEN_API_GROUPS.has(group)) {
        throw new CliError(
          `permissions[${i}].apiGroups contains disallowed group "${group}".`,
        );
      }
    }
    for (const resource of rule.resources) {
      if (resource.length === 0 || resource.includes("*")) {
        throw new CliError(
          `permissions[${i}].resources contains invalid resource "${resource}".`,
        );
      }
    }
    for (const verb of rule.verbs) {
      if (verb.length === 0 || verb.includes("*")) {
        throw new CliError(
          `permissions[${i}].verbs contains invalid verb "${verb}".`,
        );
      }
    }
  }

  let normalizedBackend: LoadedBackendConfig | undefined;
  if (plugin.backend) {
    if (
      plugin.backend.image !== undefined &&
      plugin.backend.image.trim().length === 0
    ) {
      throw new CliError("Plugin backend.image must be non-empty.");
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
    if (
      plugin.backend.healthPath !== undefined &&
      plugin.backend.healthPath.trim().length === 0
    ) {
      throw new CliError("Plugin backend.healthPath must be non-empty.");
    }
    normalizedBackend = {
      ...(plugin.backend.image !== undefined
        ? { image: plugin.backend.image.trim() }
        : {}),
      port: plugin.backend.port ?? 8080,
      healthPath: plugin.backend.healthPath?.trim() ?? "/healthz",
    };
  }

  const permissionsCopy =
    plugin.permissions.length > 0
      ? plugin.permissions.map((rule) => ({ ...rule }))
      : undefined;

  return {
    schemaVersion: 1,
    name: plugin.name,
    displayName: plugin.displayName,
    ...(plugin.description !== undefined
      ? { description: plugin.description }
      : {}),
    version: plugin.version,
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
    ...(permissionsCopy
      ? {
          permissions: permissionsCopy,
          declaredPermissions: permissionsCopy,
        }
      : {}),
    ...(normalizedBackend ? { backend: normalizedBackend } : {}),
  };
}

export async function serializePluginManifest(
  args: BuildManifestArgs,
): Promise<JsonObject> {
  if (args.pluginDir && isSdkPluginDefinition(args.rawPlugin)) {
    const sdk = await loadPluginSdk(args.pluginDir);
    if (sdk.serializeManifest) {
      let serialized: JsonObject;
      try {
        serialized = sdk.serializeManifest(args.rawPlugin, {
          panels: args.panels ?? [],
          ...(args.uiEntry !== undefined ? { uiEntry: args.uiEntry } : {}),
          ...(args.schemaVersions !== undefined
            ? { schemaVersions: args.schemaVersions }
            : {}),
          pluginApiVersion: args.pluginApiVersion,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new CliError(message);
      }
      const declaredPerms = serialized["declaredPermissions"];
      if (Array.isArray(declaredPerms) && !("permissions" in serialized)) {
        return {
          ...serialized,
          permissions: declaredPerms,
        };
      }
      return serialized;
    }
  }
  const built = buildPluginManifest(args);
  return { ...built };
}

export const pluginLoader = {
  isValidDns1035Label,
  assertDns1035Label,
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
