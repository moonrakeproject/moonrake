import {
  type ActionRole,
  type AnyPluginDefinition,
  normalizeOutputsRecord,
  type OutputDefinition,
  PLUGIN_CAPABILITIES,
  type PluginBackendConfig,
  type PluginCapability,
  type WorkloadArg,
  type WorkloadProbe,
  type WorkloadSpec,
} from "./define.js";
import {
  type CoreResourceSpec,
  isCoreResourceProvision,
  isRuntimeProvision,
  isWorkloadProvision,
  type ProvisionSpec,
} from "./provision.js";
import {
  compileSettingsSchema,
  compileStandardJsonSchema,
  type JsonSchemaObject,
} from "./settings.js";

export const PLUGIN_API_VERSION = "1.0";

const DNS_1035_LABEL_RE = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const VALID_ROLES: ReadonlySet<string> = new Set<ActionRole>([
  "viewer",
  "deployer",
  "editor",
  "admin",
]);
const VALID_CAPABILITIES: ReadonlySet<string> = new Set<PluginCapability>(
  PLUGIN_CAPABILITIES,
);
const VALID_WORKLOAD_KINDS: ReadonlySet<string> = new Set([
  "stateless",
  "stateful",
]);
const VALID_PORT_PROTOCOLS: ReadonlySet<string> = new Set(["TCP", "UDP"]);
const VALID_SECRET_FORMATS: ReadonlySet<string> = new Set([
  "alphanumeric",
  "hex",
  "base64",
]);
const VALID_CORE_RESOURCE_KINDS: ReadonlySet<string> = new Set([
  "database",
  "kv",
  "object-storage",
]);
const VALID_DATABASE_ENGINES: ReadonlySet<string> = new Set(["postgres"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function serializeOutputs(
  outputs: readonly OutputDefinition[],
  ownerLabel: string,
): ManifestOutput[] {
  const seen = new Set<string>();
  const result: ManifestOutput[] = [];
  for (let i = 0; i < outputs.length; i++) {
    const out = outputs[i];
    if (out === undefined) {
      continue;
    }
    if (out.name.trim().length === 0) {
      throw new Error(`${ownerLabel} outputs[${i}].name must be non-empty`);
    }
    if (seen.has(out.name)) {
      throw new Error(`Duplicate output name "${out.name}" on ${ownerLabel}`);
    }
    seen.add(out.name);

    const hasValue =
      typeof out.value === "string" && out.value.trim().length > 0;
    const hasBackends =
      out.backends !== undefined && Object.keys(out.backends).length > 0;
    if (!hasValue && !hasBackends) {
      throw new Error(
        `componentType "${ownerLabel}" output "${out.name}" value must be non-empty (or specify backends)`,
      );
    }

    let serializedBackends:
      | Record<string, Readonly<Record<string, unknown>>>
      | undefined;
    if (out.backends !== undefined) {
      serializedBackends = {};
      for (const [rt, ref] of Object.entries(out.backends)) {
        assertDns1035Label(
          rt,
          `${ownerLabel} output "${out.name}" backend runtime`,
        );
        if (!isPlainObject(ref) || Object.keys(ref).length === 0) {
          throw new Error(
            `${ownerLabel} output "${out.name}" backend "${rt}" must be a non-empty object`,
          );
        }
        serializedBackends[rt] = { ...ref };
      }
    }

    result.push({
      name: out.name,
      ...(out.value !== undefined ? { value: out.value } : {}),
      ...(serializedBackends !== undefined
        ? { backends: serializedBackends }
        : {}),
      ...(out.description !== undefined
        ? { description: out.description }
        : {}),
      ...(out.sensitive !== undefined ? { sensitive: out.sensitive } : {}),
    });
  }
  return result;
}

function assertCoreResourceSpec(
  spec: CoreResourceSpec,
  label: string,
): CoreResourceSpec {
  if (!isPlainObject(spec) || !VALID_CORE_RESOURCE_KINDS.has(spec.kind)) {
    throw new Error(
      `Invalid ${label}.kind "${String(spec?.kind)}": expected one of database, kv, object-storage`,
    );
  }
  if (spec.kind === "database") {
    if (spec.database === undefined) {
      throw new Error(`${label}.database is required when kind is "database"`);
    }
    if (!VALID_DATABASE_ENGINES.has(spec.database.engine)) {
      throw new Error(
        `Invalid ${label}.database.engine "${String(spec.database.engine)}": expected "postgres"`,
      );
    }
    return {
      kind: "database",
      database: { ...spec.database },
    };
  }
  if (spec.kind === "kv") {
    return {
      kind: "kv",
      ...(spec.kv !== undefined ? { kv: { ...spec.kv } } : {}),
    };
  }
  return {
    kind: "object-storage",
    ...(spec.objectStorage !== undefined
      ? { objectStorage: { ...spec.objectStorage } }
      : {}),
  };
}

function effectiveProvisionId(spec: ProvisionSpec): string {
  if (spec.id !== undefined && spec.id.trim().length > 0) {
    return spec.id.trim();
  }
  if (isRuntimeProvision(spec)) {
    return spec.runtime;
  }
  if (isCoreResourceProvision(spec)) {
    return spec.resource.kind;
  }
  return "workload";
}

function serializeProvisions(
  provisions: readonly ProvisionSpec[],
  componentTypeId: string,
): ManifestProvision[] {
  const seenIds = new Set<string>();
  const result: ManifestProvision[] = [];

  for (let i = 0; i < provisions.length; i++) {
    const p = provisions[i];
    if (p === undefined) {
      continue;
    }
    const label = `componentType "${componentTypeId}" provisions[${i}]`;

    if (p.id !== undefined) {
      assertDns1035Label(p.id, `${label}.id`);
    }

    const effId = effectiveProvisionId(p);
    if (seenIds.has(effId)) {
      throw new Error(
        `Duplicate provision id "${effId}" on componentType "${componentTypeId}" (set explicit distinct "id" on each option)`,
      );
    }
    seenIds.add(effId);

    const hasWorkload = isWorkloadProvision(p);
    const hasResource = isCoreResourceProvision(p);
    const hasRuntime = isRuntimeProvision(p);
    const modeCount = [hasWorkload, hasResource, hasRuntime].filter(
      Boolean,
    ).length;
    if (modeCount !== 1) {
      throw new Error(
        `${label} must specify exactly one of workload, resource, or runtime+config`,
      );
    }

    const provOutputs =
      p.outputs !== undefined
        ? serializeOutputs(normalizeOutputsRecord(p.outputs), label)
        : undefined;
    const provSettingsSchema =
      p.settings !== undefined ? compileSettingsSchema(p.settings) : undefined;

    const common = {
      ...(p.id !== undefined ? { id: p.id } : {}),
      ...(p.displayName !== undefined ? { displayName: p.displayName } : {}),
      ...(p.description !== undefined ? { description: p.description } : {}),
      ...(provSettingsSchema !== undefined
        ? { settingsSchema: provSettingsSchema }
        : {}),
      ...(provOutputs !== undefined && provOutputs.length > 0
        ? { outputs: provOutputs }
        : {}),
    };

    if (hasWorkload) {
      assertWorkloadSpec(p.workload, componentTypeId);
      result.push({
        ...common,
        workload: p.workload,
      });
      continue;
    }

    if (hasResource) {
      const resourceSpec = assertCoreResourceSpec(
        p.resource,
        `${label}.resource`,
      );
      result.push({
        ...common,
        resource: resourceSpec,
      });
      continue;
    }

    if (hasRuntime) {
      assertDns1035Label(p.runtime, `${label}.runtime`);
      if (!isPlainObject(p.config) || Object.keys(p.config).length === 0) {
        throw new Error(`${label}.config must be a non-empty object`);
      }
      result.push({
        ...common,
        runtime: p.runtime,
        config: { ...p.config },
      });
    }
  }

  return result;
}

export interface ManifestOutput {
  readonly name: string;
  readonly value?: string;
  readonly backends?: Readonly<
    Record<string, Readonly<Record<string, unknown>>>
  >;
  readonly description?: string;
  readonly sensitive?: boolean;
}

export interface ManifestProvision {
  readonly id?: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly runtime?: string;
  readonly workload?: WorkloadSpec;
  readonly resource?: CoreResourceSpec;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly settingsSchema?: JsonSchemaObject;
  readonly outputs?: readonly ManifestOutput[];
}

export interface ManifestComponentType {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly icon?: string;
  readonly schemaVersion: number;
  readonly workload?: WorkloadSpec;
  readonly provisions?: readonly ManifestProvision[];
  readonly settingsSchema: JsonSchemaObject;
  readonly outputs: readonly ManifestOutput[];
}

export interface ManifestPanel {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly componentTypes: readonly string[];
}

export interface ManifestAction {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly componentTypes: readonly string[];
  readonly role: ActionRole;
  readonly mutating: boolean;
  readonly streaming: boolean;
  readonly inputSchema?: Record<string, unknown>;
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
  readonly uiEntry?: string;
  readonly componentTypes: readonly ManifestComponentType[];
  readonly panels: readonly ManifestPanel[];
  readonly actions: readonly ManifestAction[];
  readonly capabilities?: readonly PluginCapability[];
  readonly backend?: PluginBackendConfig;
}

export interface SerializeManifestArgs {
  readonly panels?: readonly ManifestPanel[];
  readonly uiEntry?: string;
  readonly schemaVersions?: Readonly<Record<string, number>>;
  readonly pluginApiVersion?: string;
  readonly version?: string;
}

export function toManifestPanels(
  panels: readonly ManifestPanel[],
): readonly ManifestPanel[] {
  return panels.map((panel) => ({
    id: panel.id,
    title: panel.title,
    ...(panel.icon !== undefined ? { icon: panel.icon } : {}),
    componentTypes: [...panel.componentTypes],
  }));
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
      `Unknown local componentType "${target}" on ${ownerLabel}: declare it in plugin.components or qualify it as "<plugin>/<componentType>"`,
    );
  }
}

function assertPortValue(port: string | number, label: string): void {
  if (typeof port === "number") {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(
        `Invalid ${label} "${port}": must be an integer between 1 and 65535`,
      );
    }
    return;
  }
  if (typeof port !== "string" || port.trim().length === 0) {
    throw new Error(
      `Invalid ${label}: must be a non-empty string or port number`,
    );
  }
}

function assertWorkloadArgs(args: readonly WorkloadArg[], label: string): void {
  for (let i = 0; i < args.length; i++) {
    const entry = args[i];
    if (typeof entry === "string") {
      continue;
    }
    if (typeof entry !== "object" || entry === null) {
      throw new Error(
        `${label}[${i}] must be a string or conditional arg object`,
      );
    }
    if (typeof entry.value === "string") {
      continue;
    }
    if (
      !Array.isArray(entry.value) ||
      entry.value.some((item) => typeof item !== "string")
    ) {
      throw new Error(
        `${label}[${i}].value must be a string or array of strings`,
      );
    }
  }
}

function assertWorkloadProbe(probe: WorkloadProbe, label: string): void {
  const configured = [
    probe.httpGet !== undefined,
    probe.tcpSocket !== undefined,
    probe.exec !== undefined,
  ].filter(Boolean).length;

  if (configured !== 1) {
    throw new Error(
      `${label} must specify exactly one of httpGet, tcpSocket, or exec`,
    );
  }

  if (probe.httpGet !== undefined) {
    if (
      probe.httpGet.path.trim().length === 0 ||
      !probe.httpGet.path.startsWith("/")
    ) {
      throw new Error(`${label}.httpGet.path must start with '/'`);
    }
    assertPortValue(probe.httpGet.port, `${label}.httpGet.port`);
  }

  if (probe.tcpSocket !== undefined) {
    assertPortValue(probe.tcpSocket.port, `${label}.tcpSocket.port`);
  }

  if (probe.exec !== undefined) {
    if (
      !Array.isArray(probe.exec) ||
      probe.exec.length === 0 ||
      probe.exec.some((item) => typeof item !== "string" || item.length === 0)
    ) {
      throw new Error(
        `${label}.exec must be a non-empty array of non-empty strings`,
      );
    }
  }

  if (
    probe.initialDelaySeconds !== undefined &&
    (!Number.isInteger(probe.initialDelaySeconds) ||
      probe.initialDelaySeconds < 0)
  ) {
    throw new Error(
      `${label}.initialDelaySeconds must be a non-negative integer`,
    );
  }

  if (
    probe.periodSeconds !== undefined &&
    (!Number.isInteger(probe.periodSeconds) || probe.periodSeconds < 1)
  ) {
    throw new Error(`${label}.periodSeconds must be a positive integer`);
  }
}

function assertWorkloadSpec(
  workload: WorkloadSpec,
  componentTypeId: string,
): void {
  const prefix = `componentType "${componentTypeId}" workload`;

  if (typeof workload !== "object" || workload === null) {
    throw new Error(`${prefix} is required`);
  }

  if (!VALID_WORKLOAD_KINDS.has(workload.kind)) {
    throw new Error(
      `Invalid ${prefix}.kind "${String(workload.kind)}": expected "stateless" or "stateful"`,
    );
  }

  if (
    typeof workload.image !== "string" ||
    workload.image.trim().length === 0
  ) {
    throw new Error(`${prefix}.image must be non-empty`);
  }

  if (workload.replicas !== undefined) {
    if (typeof workload.replicas === "number") {
      if (!Number.isInteger(workload.replicas) || workload.replicas < 0) {
        throw new Error(
          `Invalid ${prefix}.replicas "${workload.replicas}": must be a non-negative integer`,
        );
      }
    } else if (
      typeof workload.replicas !== "string" ||
      workload.replicas.trim().length === 0
    ) {
      throw new Error(
        `${prefix}.replicas must be a non-empty string or non-negative integer`,
      );
    }
  }

  if (workload.command !== undefined) {
    assertWorkloadArgs(workload.command, `${prefix}.command`);
  }

  if (workload.args !== undefined) {
    assertWorkloadArgs(workload.args, `${prefix}.args`);
  }

  if (workload.env !== undefined) {
    for (const [key, val] of Object.entries(workload.env)) {
      if (key.trim().length === 0) {
        throw new Error(`${prefix}.env keys must be non-empty`);
      }
      if (typeof val !== "string") {
        if (
          typeof val !== "object" ||
          val === null ||
          typeof val.value !== "string"
        ) {
          throw new Error(
            `${prefix}.env["${key}"] must be a string or { when?, value }`,
          );
        }
      }
    }
  }

  if (workload.ports !== undefined) {
    const portNames = new Set<string>();
    for (let i = 0; i < workload.ports.length; i++) {
      const p = workload.ports[i];
      if (p === undefined) {
        continue;
      }
      if (p.name.trim().length === 0) {
        throw new Error(`${prefix}.ports[${i}].name must be non-empty`);
      }
      if (portNames.has(p.name)) {
        throw new Error(`Duplicate ${prefix}.ports name "${p.name}"`);
      }
      portNames.add(p.name);
      assertPortValue(p.port, `${prefix}.ports[${i}].port`);
      if (p.protocol !== undefined && !VALID_PORT_PROTOCOLS.has(p.protocol)) {
        throw new Error(
          `Invalid ${prefix}.ports[${i}].protocol "${String(p.protocol)}": expected "TCP" or "UDP"`,
        );
      }
    }
  }

  if (workload.secrets !== undefined) {
    for (const [key, secret] of Object.entries(workload.secrets)) {
      if (key.trim().length === 0) {
        throw new Error(`${prefix}.secrets keys must be non-empty`);
      }
      if (!VALID_SECRET_FORMATS.has(secret.generate)) {
        throw new Error(
          `Invalid ${prefix}.secrets["${key}"].generate "${String(secret.generate)}": expected "alphanumeric", "hex", or "base64"`,
        );
      }
      if (
        secret.length !== undefined &&
        (!Number.isInteger(secret.length) || secret.length < 1)
      ) {
        throw new Error(
          `Invalid ${prefix}.secrets["${key}"].length "${secret.length}": must be a positive integer`,
        );
      }
    }
  }

  if (workload.files !== undefined) {
    const filePaths = new Set<string>();
    for (let i = 0; i < workload.files.length; i++) {
      const file = workload.files[i];
      if (file === undefined) {
        continue;
      }
      if (file.path.trim().length === 0 || !file.path.startsWith("/")) {
        throw new Error(
          `${prefix}.files[${i}].path "${file.path}" must be a non-empty absolute path`,
        );
      }
      if (filePaths.has(file.path)) {
        throw new Error(`Duplicate ${prefix}.files path "${file.path}"`);
      }
      filePaths.add(file.path);
      if (typeof file.content !== "string") {
        throw new Error(`${prefix}.files[${i}].content must be a string`);
      }
    }
  }

  if (workload.volumes !== undefined) {
    const volNames = new Set<string>();
    for (let i = 0; i < workload.volumes.length; i++) {
      const vol = workload.volumes[i];
      if (vol === undefined) {
        continue;
      }
      if (vol.name.trim().length === 0) {
        throw new Error(`${prefix}.volumes[${i}].name must be non-empty`);
      }
      if (volNames.has(vol.name)) {
        throw new Error(`Duplicate ${prefix}.volumes name "${vol.name}"`);
      }
      volNames.add(vol.name);
      if (vol.mountPath.trim().length === 0 || !vol.mountPath.startsWith("/")) {
        throw new Error(
          `${prefix}.volumes[${i}].mountPath "${vol.mountPath}" must be a non-empty absolute path`,
        );
      }
      if (vol.size.trim().length === 0) {
        throw new Error(`${prefix}.volumes[${i}].size must be non-empty`);
      }
    }
  }

  if (workload.probes !== undefined) {
    if (workload.probes.readiness !== undefined) {
      assertWorkloadProbe(
        workload.probes.readiness,
        `${prefix}.probes.readiness`,
      );
    }
    if (workload.probes.liveness !== undefined) {
      assertWorkloadProbe(
        workload.probes.liveness,
        `${prefix}.probes.liveness`,
      );
    }
  }

  if (workload.route !== undefined) {
    if (workload.route.host.trim().length === 0) {
      throw new Error(`${prefix}.route.host must be non-empty`);
    }
    assertPortValue(workload.route.port, `${prefix}.route.port`);
  }
}

function assertCapabilities(capabilities: readonly PluginCapability[]): void {
  const seen = new Set<string>();
  for (let i = 0; i < capabilities.length; i++) {
    const cap = capabilities[i];
    if (cap === undefined || !VALID_CAPABILITIES.has(cap)) {
      throw new Error(
        `Invalid capability "${String(cap)}" at capabilities[${i}]: expected one of ${PLUGIN_CAPABILITIES.join(", ")}`,
      );
    }
    if (seen.has(cap)) {
      throw new Error(`Duplicate capability "${cap}" in plugin capabilities`);
    }
    seen.add(cap);
  }
}

function assertRelativeEntry(entry: string, label: string): void {
  if (entry.length === 0 || entry.trim() !== entry) {
    throw new Error(
      `${label} "${entry}" must be non-empty without surrounding whitespace`,
    );
  }
  if (entry.includes("\0")) {
    throw new Error(`${label} "${entry}" must not contain NUL bytes`);
  }
  if (entry.includes("\\")) {
    throw new Error(`${label} "${entry}" must use forward slashes`);
  }
  if (entry.startsWith("/")) {
    throw new Error(`${label} "${entry}" must be a relative path`);
  }
  const segments = entry.split("/");
  if (segments.includes("..")) {
    throw new Error(`${label} "${entry}" must not traverse parent directories`);
  }
  if (segments.includes(".")) {
    throw new Error(`${label} "${entry}" must not contain "." path segments`);
  }
}

function assertPinnedImageRef(raw: string, label: string): void {
  if (raw.length === 0 || raw.trim() !== raw || /\s/.test(raw)) {
    throw new Error(
      `Invalid ${label} "${raw}": must be non-empty without whitespace`,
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
      throw new Error(
        `Invalid ${label} "${raw}": must be a valid digest-pinned OCI image reference`,
      );
    }
    return;
  }
  const lastSlash = raw.lastIndexOf("/");
  const lastColon = raw.lastIndexOf(":");
  if (lastColon <= lastSlash) {
    throw new Error(
      `Invalid ${label} "${raw}": must specify an explicit version tag or @sha256 digest`,
    );
  }
  const namePart = raw.slice(0, lastColon);
  const tag = raw.slice(lastColon + 1);
  if (namePart.length === 0 || tag.length === 0 || tag === "latest") {
    throw new Error(
      `Invalid ${label} "${raw}": must specify a pinned version tag (":latest" is forbidden)`,
    );
  }
}

function assertHealthPath(raw: string, label: string): void {
  if (raw.length === 0 || !raw.startsWith("/") || /\s/.test(raw)) {
    throw new Error(
      `Invalid ${label} "${raw}": must start with '/' and contain no whitespace`,
    );
  }
}

export function serializeManifest(
  plugin: AnyPluginDefinition,
  opts?: SerializeManifestArgs,
): PluginManifest {
  const pluginApiVersion = opts?.pluginApiVersion ?? PLUGIN_API_VERSION;
  const version = opts?.version ?? plugin.version;

  assertDns1035Label(plugin.name, "plugin name", 47);

  if (plugin.displayName.trim().length === 0) {
    throw new Error("Plugin displayName must be non-empty");
  }
  if (!SEMVER_RE.test(version)) {
    throw new Error(
      `Invalid plugin version "${version}": must be a valid semantic version`,
    );
  }
  if (pluginApiVersion.trim().length === 0) {
    throw new Error("pluginApiVersion must be non-empty");
  }

  if (opts?.uiEntry !== undefined) {
    assertRelativeEntry(opts.uiEntry, "Plugin uiEntry");
  }

  const componentTypeIds = new Set<string>();
  const componentTypes: ManifestComponentType[] = [];

  for (const ct of plugin.resolvedComponents) {
    assertDns1035Label(ct.id, "componentType id");
    if (componentTypeIds.has(ct.id)) {
      throw new Error(`Duplicate componentType id "${ct.id}"`);
    }
    componentTypeIds.add(ct.id);

    if (ct.displayName.trim().length === 0) {
      throw new Error(`componentType "${ct.id}" displayName must be non-empty`);
    }

    const schemaVersion = opts?.schemaVersions?.[ct.id] ?? 1;
    if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
      throw new Error(
        `componentType "${ct.id}" schemaVersion must be a positive integer`,
      );
    }

    let serializedProvisions: ManifestProvision[] | undefined;
    let serializedWorkload: WorkloadSpec | undefined;

    if (ct.provisions.length > 0) {
      serializedProvisions = serializeProvisions(ct.provisions, ct.id);
    } else if (ct.workload !== undefined) {
      assertWorkloadSpec(ct.workload, ct.id);
      serializedWorkload = ct.workload;
    } else {
      throw new Error(
        `componentType "${ct.id}" requires either workload or provisions`,
      );
    }

    const outputs = serializeOutputs(ct.outputs, ct.id);

    componentTypes.push({
      id: ct.id,
      displayName: ct.displayName,
      ...(ct.description !== undefined ? { description: ct.description } : {}),
      ...(ct.icon !== undefined ? { icon: ct.icon } : {}),
      schemaVersion,
      ...(serializedWorkload !== undefined
        ? { workload: serializedWorkload }
        : {}),
      ...(serializedProvisions !== undefined
        ? { provisions: serializedProvisions }
        : {}),
      settingsSchema: compileSettingsSchema(ct.settings),
      outputs,
    });
  }

  const actionIds = new Set<string>();
  const actions: ManifestAction[] = [];

  for (const action of plugin.resolvedActions) {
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

    const inputSchema =
      action.inputSchema !== undefined
        ? compileStandardJsonSchema(action.inputSchema, "input")
        : undefined;
    const outputSchema =
      action.outputSchema !== undefined
        ? compileStandardJsonSchema(action.outputSchema, "output")
        : undefined;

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
      ...(inputSchema !== undefined ? { inputSchema } : {}),
      ...(outputSchema !== undefined ? { outputSchema } : {}),
    });
  }

  const panelIds = new Set<string>();
  const panels: ManifestPanel[] = [];
  const sourcePanels = opts?.panels ?? toManifestPanels(plugin.panels);

  for (const panel of sourcePanels) {
    assertDns1035Label(panel.id, "panel id");
    if (panelIds.has(panel.id)) {
      throw new Error(`Duplicate panel id "${panel.id}"`);
    }
    panelIds.add(panel.id);

    if (panel.title.trim().length === 0) {
      throw new Error(`Panel "${panel.id}" title must be non-empty`);
    }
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

    panels.push({
      id: panel.id,
      title: panel.title,
      ...(panel.icon !== undefined ? { icon: panel.icon } : {}),
      componentTypes: [...panel.componentTypes],
    });
  }

  if (panels.length > 0 && opts?.uiEntry === undefined) {
    throw new Error(
      'Plugin manifest requires "uiEntry" when panels are declared',
    );
  }

  assertCapabilities(plugin.capabilities);

  let serializedBackend: PluginBackendConfig | undefined;
  if (plugin.backend !== undefined) {
    if (plugin.backend.image === undefined) {
      throw new Error(
        "Plugin backend.image is required when backend is specified",
      );
    }
    assertPinnedImageRef(plugin.backend.image, "plugin backend.image");
    if (
      plugin.backend.port !== undefined &&
      (!Number.isInteger(plugin.backend.port) ||
        plugin.backend.port < 1 ||
        plugin.backend.port > 65535)
    ) {
      throw new Error(
        `Invalid plugin backend.port "${plugin.backend.port}": must be an integer between 1 and 65535`,
      );
    }
    if (plugin.backend.healthPath !== undefined) {
      assertHealthPath(plugin.backend.healthPath, "plugin backend.healthPath");
    }
    serializedBackend = {
      image: plugin.backend.image,
      port: plugin.backend.port ?? 8080,
      healthPath: plugin.backend.healthPath ?? "/healthz",
    };
  }

  const schemaVersion: 1 = 1;

  return {
    schemaVersion,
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
    ...(opts?.uiEntry !== undefined ? { uiEntry: opts.uiEntry } : {}),
    componentTypes,
    panels,
    actions,
    ...(plugin.capabilities.length > 0
      ? { capabilities: [...plugin.capabilities] }
      : {}),
    ...(serializedBackend !== undefined ? { backend: serializedBackend } : {}),
  };
}
