import { existsSync, readFileSync } from "node:fs";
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
  outputs: LoadedOutputDefinition[];
}

export interface LoadedPanelDefinition {
  id: string;
  title: string;
  icon?: string;
  componentTypes: string[];
  entrypoint: string;
  requiredAction?: string;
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
  chart: string;
  port: number;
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
  pluginApiVersion: string;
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
  componentTypes: LoadedComponentTypeDefinition[];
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

export interface ResolvePluginApiVersionArgs {
  pluginDir: string;
}

export interface BuildManifestArgs {
  plugin: LoadedPluginDefinition;
  pluginApiVersion: string;
  panelEntrypoints?: ReadonlyMap<string, string>;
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

  const candidates = [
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
    `Could not find a plugin definition in "${root}". Expected src/plugin.ts (or src/plugin.js).`,
  );
}

function parseSettingsSchema(rawComponentType: JsonObject): JsonObject {
  const settings = rawComponentType["settings"];
  if (isRecord(settings) && isRecord(settings["jsonSchema"])) {
    return settings["jsonSchema"];
  }
  if (isRecord(rawComponentType["settingsSchema"])) {
    return rawComponentType["settingsSchema"];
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

function parsePluginObject(
  raw: unknown,
  entryPath: string,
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
  const rawComponentTypes = raw["componentTypes"];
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
        settingsSchema: parseSettingsSchema(item),
        outputs: parseOutputs(item["outputs"]),
      });
    }
  }

  const panels: LoadedPanelDefinition[] = [];
  const rawPanels = raw["panels"];
  if (Array.isArray(rawPanels)) {
    for (const item of rawPanels) {
      if (!isRecord(item)) {
        continue;
      }
      const id = readString(item, "id") ?? "";
      const title = readString(item, "title") ?? "";
      const icon = readString(item, "icon");
      const ctList = readStringArray(item, "componentTypes") ?? [];
      const entrypoint = readString(item, "entrypoint") ?? "";
      const requiredAction = readString(item, "requiredAction");
      panels.push({
        id,
        title,
        ...(icon !== undefined ? { icon } : {}),
        componentTypes: ctList,
        entrypoint,
        ...(requiredAction !== undefined ? { requiredAction } : {}),
      });
    }
  }

  const actions: LoadedActionDefinition[] = [];
  const rawActions = raw["actions"];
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
      const inputSchema = isRecord(item["inputSchema"])
        ? item["inputSchema"]
        : undefined;
      const outputSchema = isRecord(item["outputSchema"])
        ? item["outputSchema"]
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
    const chart = readString(rawBackend, "chart") ?? "";
    const port = readNumber(rawBackend, "port") ?? 8080;
    const healthPath = readString(rawBackend, "healthPath");
    backend = {
      chart,
      port,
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
  const plugin = parsePluginObject(candidate, entryPath);
  const pluginApiVersion = resolvePluginApiVersion({ pluginDir });

  return {
    pluginDir,
    entryPath,
    plugin,
    pluginApiVersion,
  };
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

  const componentTypeIds = new Set<string>();
  for (const ct of plugin.componentTypes) {
    assertDns1035Label(ct.id, "componentType id");
    if (componentTypeIds.has(ct.id)) {
      throw new CliError(`Duplicate componentType id "${ct.id}".`);
    }
    componentTypeIds.add(ct.id);
    if (!Number.isInteger(ct.schemaVersion) || ct.schemaVersion < 1) {
      throw new CliError(
        `componentType "${ct.id}" schemaVersion must be a positive integer.`,
      );
    }
    if (ct.chart.trim().length === 0) {
      throw new CliError(`componentType "${ct.id}" chart must be non-empty.`);
    }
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

  const panelIds = new Set<string>();
  const panels: LoadedPanelDefinition[] = [];
  for (const panel of plugin.panels) {
    assertDns1035Label(panel.id, "panel id");
    if (panelIds.has(panel.id)) {
      throw new CliError(`Duplicate panel id "${panel.id}".`);
    }
    panelIds.add(panel.id);
    if (panel.title.trim().length === 0) {
      throw new CliError(`Panel "${panel.id}" title must be non-empty.`);
    }
    const entrypoint = args.panelEntrypoints?.get(panel.id) ?? panel.entrypoint;
    const trimmedEntry = entrypoint.trim();
    if (
      trimmedEntry.length === 0 ||
      trimmedEntry.startsWith("/") ||
      trimmedEntry.startsWith("\\") ||
      trimmedEntry.split(/[\\/]+/).includes("..")
    ) {
      throw new CliError(
        `Panel "${panel.id}" entrypoint "${entrypoint}" must be a safe relative path.`,
      );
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
    if (
      panel.requiredAction !== undefined &&
      !actionIds.has(panel.requiredAction)
    ) {
      throw new CliError(
        `Panel "${panel.id}" references unknown requiredAction "${panel.requiredAction}".`,
      );
    }
    panels.push({
      ...panel,
      entrypoint: trimmedEntry.replace(/\\/g, "/"),
    });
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

  if (plugin.backend) {
    if (plugin.backend.chart.trim().length === 0) {
      throw new CliError("Plugin backend.chart must be non-empty.");
    }
    if (
      !Number.isInteger(plugin.backend.port) ||
      plugin.backend.port < 1 ||
      plugin.backend.port > 65535
    ) {
      throw new CliError(
        `Invalid plugin backend.port "${plugin.backend.port}".`,
      );
    }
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
    componentTypes: plugin.componentTypes.map((ct) => ({ ...ct })),
    panels,
    actions: plugin.actions.map((action) => ({ ...action })),
    ...(permissionsCopy
      ? {
          permissions: permissionsCopy,
          declaredPermissions: permissionsCopy,
        }
      : {}),
    ...(plugin.backend ? { backend: { ...plugin.backend } } : {}),
  };
}

export const pluginLoader = {
  isValidDns1035Label,
  assertDns1035Label,
  extractMajorMinor,
  resolvePluginApiVersion,
  resolvePluginEntry,
  loadPlugin,
  buildPluginManifest,
};
