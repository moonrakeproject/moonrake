import type {
  ActionRole,
  OutputSource,
  PluginBackendConfig,
  PluginDefinition,
  PluginPolicyRule,
} from "./define.js";
import { compileZodSchema, type JsonSchemaObject } from "./settings.js";

export const PLUGIN_API_VERSION = "0.1.0";

const DNS_1035_LABEL_RE = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const VALID_ROLES: ReadonlySet<string> = new Set<ActionRole>([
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

export interface ManifestOutput {
  readonly name: string;
  readonly description?: string;
  readonly sensitive: boolean;
  readonly source: OutputSource;
}

export interface ManifestComponentType {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly icon?: string;
  readonly schemaVersion: number;
  readonly chart: string;
  readonly settingsSchema: JsonSchemaObject;
  readonly outputs: readonly ManifestOutput[];
}

export interface ManifestPanel {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly componentTypes: readonly string[];
  readonly entrypoint: string;
  readonly requiredAction?: string;
}

export interface ManifestAction {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly componentTypes: readonly string[];
  readonly role: ActionRole;
  readonly mutating: boolean;
  readonly streaming: boolean;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
}

export interface PluginManifest {
  readonly schemaVersion: 1;
  readonly name: string;
  readonly displayName: string;
  readonly description?: string;
  readonly version: string;
  readonly pluginApiVersion: string;
  readonly icon?: string;
  readonly homepage?: string;
  readonly repository?: string;
  readonly componentTypes: readonly ManifestComponentType[];
  readonly panels: readonly ManifestPanel[];
  readonly actions: readonly ManifestAction[];
  readonly declaredPermissions?: readonly PluginPolicyRule[];
  readonly backend?: PluginBackendConfig;
}

function assertDns1035Label(
  value: string,
  label: string,
  maxLength = 63,
): void {
  if (
    value.length === 0 ||
    value.length > maxLength ||
    !DNS_1035_LABEL_RE.test(value)
  ) {
    throw new Error(
      `Invalid ${label} "${value}": must be a DNS-1035 label (lowercase letters, digits, '-', starting with a letter, ending with a letter or digit, max ${maxLength} chars)`,
    );
  }
}

function assertComponentTypeTarget(
  target: string,
  localComponentTypeIds: ReadonlySet<string>,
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
      throw new Error(
        `Invalid componentType target "${target}" on ${ownerLabel}: expected local ID, "<plugin>/<componentType>", or "*"`,
      );
    }
    assertDns1035Label(pluginName, `${ownerLabel} target plugin`, 47);
    assertDns1035Label(componentTypeId, `${ownerLabel} target componentType`);
    return;
  }

  assertDns1035Label(target, `${ownerLabel} target componentType`);
  if (!localComponentTypeIds.has(target)) {
    throw new Error(
      `Unknown local componentType "${target}" on ${ownerLabel}: declare it in plugin.componentTypes or qualify it as "<plugin>/<componentType>"`,
    );
  }
}

function assertPolicyRule(rule: PluginPolicyRule, index: number): void {
  if (rule.apiGroups.length === 0) {
    throw new Error(`permissions[${index}].apiGroups must be non-empty`);
  }
  for (const group of rule.apiGroups) {
    if (group.includes("*")) {
      throw new Error(
        `permissions[${index}].apiGroups must not contain wildcard "*"`,
      );
    }
    if (FORBIDDEN_API_GROUPS.has(group)) {
      throw new Error(
        `permissions[${index}].apiGroups must not grant access to "${group}"`,
      );
    }
  }

  if (rule.resources.length === 0) {
    throw new Error(`permissions[${index}].resources must be non-empty`);
  }
  for (const resource of rule.resources) {
    if (resource.length === 0 || resource.includes("*")) {
      throw new Error(
        `permissions[${index}].resources must contain non-empty entries without wildcard "*"`,
      );
    }
  }

  if (rule.verbs.length === 0) {
    throw new Error(`permissions[${index}].verbs must be non-empty`);
  }
  for (const verb of rule.verbs) {
    if (verb.length === 0 || verb.includes("*")) {
      throw new Error(
        `permissions[${index}].verbs must contain non-empty entries without wildcard "*"`,
      );
    }
  }
}

function assertRelativeEntrypoint(entrypoint: string, panelId: string): void {
  const trimmed = entrypoint.trim();
  if (trimmed.length === 0) {
    throw new Error(`Panel "${panelId}" entrypoint must be non-empty`);
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw new Error(
      `Panel "${panelId}" entrypoint "${entrypoint}" must be a relative path`,
    );
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes("..")) {
    throw new Error(
      `Panel "${panelId}" entrypoint "${entrypoint}" must not traverse parent directories`,
    );
  }
}

export function serializeManifest(
  plugin: PluginDefinition,
  pluginApiVersion: string = PLUGIN_API_VERSION,
): PluginManifest {
  assertDns1035Label(plugin.name, "plugin name", 47);

  if (plugin.displayName.trim().length === 0) {
    throw new Error("Plugin displayName must be non-empty");
  }
  if (!SEMVER_RE.test(plugin.version)) {
    throw new Error(
      `Invalid plugin version "${plugin.version}": must be a valid semantic version`,
    );
  }
  if (pluginApiVersion.trim().length === 0) {
    throw new Error("pluginApiVersion must be non-empty");
  }

  const componentTypeIds = new Set<string>();
  const componentTypes: ManifestComponentType[] = [];

  for (const ct of plugin.componentTypes) {
    assertDns1035Label(ct.id, "componentType id");
    if (componentTypeIds.has(ct.id)) {
      throw new Error(`Duplicate componentType id "${ct.id}"`);
    }
    componentTypeIds.add(ct.id);

    if (ct.displayName.trim().length === 0) {
      throw new Error(`componentType "${ct.id}" displayName must be non-empty`);
    }
    if (!Number.isInteger(ct.schemaVersion) || ct.schemaVersion < 1) {
      throw new Error(
        `componentType "${ct.id}" schemaVersion must be a positive integer`,
      );
    }
    if (ct.chart.trim().length === 0) {
      throw new Error(`componentType "${ct.id}" chart must be non-empty`);
    }

    const outputNames = new Set<string>();
    const outputs: ManifestOutput[] = [];
    for (const out of ct.outputs) {
      if (out.name.trim().length === 0) {
        throw new Error(
          `componentType "${ct.id}" output name must be non-empty`,
        );
      }
      if (outputNames.has(out.name)) {
        throw new Error(
          `Duplicate output name "${out.name}" in componentType "${ct.id}"`,
        );
      }
      outputNames.add(out.name);
      outputs.push({
        name: out.name,
        ...(out.description !== undefined
          ? { description: out.description }
          : {}),
        sensitive: out.sensitive,
        source: out.source,
      });
    }

    componentTypes.push({
      id: ct.id,
      displayName: ct.displayName,
      ...(ct.description !== undefined ? { description: ct.description } : {}),
      ...(ct.icon !== undefined ? { icon: ct.icon } : {}),
      schemaVersion: ct.schemaVersion,
      chart: ct.chart,
      settingsSchema: ct.settings.jsonSchema,
      outputs,
    });
  }

  const actionIds = new Set<string>();
  const actions: ManifestAction[] = [];

  for (const action of plugin.actions) {
    assertDns1035Label(action.id, "action id");
    if (actionIds.has(action.id)) {
      throw new Error(`Duplicate action id "${action.id}"`);
    }
    actionIds.add(action.id);

    if (!VALID_ROLES.has(action.role)) {
      throw new Error(
        `Invalid role "${action.role}" on action "${action.id}": expected one of viewer, deployer, editor, admin`,
      );
    }
    if (action.componentTypes.length === 0) {
      throw new Error(
        `Action "${action.id}" must target at least one componentType`,
      );
    }
    for (const target of action.componentTypes) {
      assertComponentTypeTarget(
        target,
        componentTypeIds,
        `action "${action.id}"`,
      );
    }

    actions.push({
      id: action.id,
      displayName: action.displayName,
      ...(action.description !== undefined
        ? { description: action.description }
        : {}),
      componentTypes: [...action.componentTypes],
      role: action.role,
      mutating: action.mutating,
      streaming: action.streaming,
      inputSchema: compileZodSchema(action.input),
      ...(action.output !== undefined
        ? { outputSchema: compileZodSchema(action.output) }
        : {}),
    });
  }

  const panelIds = new Set<string>();
  const panels: ManifestPanel[] = [];

  for (const panel of plugin.panels) {
    assertDns1035Label(panel.id, "panel id");
    if (panelIds.has(panel.id)) {
      throw new Error(`Duplicate panel id "${panel.id}"`);
    }
    panelIds.add(panel.id);

    if (panel.title.trim().length === 0) {
      throw new Error(`Panel "${panel.id}" title must be non-empty`);
    }
    assertRelativeEntrypoint(panel.entrypoint, panel.id);
    if (panel.componentTypes.length === 0) {
      throw new Error(
        `Panel "${panel.id}" must target at least one componentType`,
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
      throw new Error(
        `Panel "${panel.id}" references unknown requiredAction "${panel.requiredAction}"`,
      );
    }

    panels.push({
      id: panel.id,
      title: panel.title,
      ...(panel.icon !== undefined ? { icon: panel.icon } : {}),
      componentTypes: [...panel.componentTypes],
      entrypoint: panel.entrypoint,
      ...(panel.requiredAction !== undefined
        ? { requiredAction: panel.requiredAction }
        : {}),
    });
  }

  for (let i = 0; i < plugin.permissions.length; i++) {
    const rule = plugin.permissions[i];
    if (rule !== undefined) {
      assertPolicyRule(rule, i);
    }
  }

  if (plugin.backend !== undefined) {
    if (plugin.backend.chart.trim().length === 0) {
      throw new Error("Plugin backend.chart must be non-empty");
    }
    if (
      !Number.isInteger(plugin.backend.port) ||
      plugin.backend.port < 1 ||
      plugin.backend.port > 65535
    ) {
      throw new Error(
        `Invalid plugin backend.port "${plugin.backend.port}": must be an integer between 1 and 65535`,
      );
    }
  }

  const schemaVersion: 1 = 1;

  return {
    schemaVersion,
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
    componentTypes,
    panels,
    actions,
    ...(plugin.permissions.length > 0
      ? { declaredPermissions: plugin.permissions.map((r) => ({ ...r })) }
      : {}),
    ...(plugin.backend !== undefined ? { backend: { ...plugin.backend } } : {}),
  };
}
