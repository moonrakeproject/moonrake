import type {
  Component,
  ComponentOutput,
  EnvVar,
  Environment,
  HealthCheck,
  Instance,
  Position,
  PullSecretRef,
  RegistryScope,
  Release,
  Resources,
  SecretKey,
  SecretKeyRef,
  Source,
  StagedChange,
  StagedChangeKind,
  StagedChangeOp,
} from "@/lib/api";

// ─── Runtime narrowing helpers (zero `as` casts) ────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(
  obj: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  if (!obj) return undefined;
  const val = obj[key];
  return typeof val === "string" ? val : undefined;
}

function readNumber(
  obj: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  if (!obj) return undefined;
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function readBoolean(
  obj: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  if (!obj) return undefined;
  const val = obj[key];
  return typeof val === "boolean" ? val : undefined;
}

function readRecord(
  obj: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  if (!obj) return undefined;
  const val = obj[key];
  return isRecord(val) ? val : undefined;
}

function readStringArray(
  obj: Record<string, unknown> | undefined,
  key: string,
): string[] | undefined {
  if (!obj) return undefined;
  const val = obj[key];
  if (!Array.isArray(val)) return undefined;
  const out: string[] = [];
  for (const item of val) {
    if (typeof item === "string") {
      out.push(item);
    }
  }
  return out;
}

function readPosition(
  obj: Record<string, unknown> | undefined,
  key: string,
): Position | undefined {
  const raw = readRecord(obj, key);
  if (!raw) return undefined;
  const x = readNumber(raw, "x");
  const y = readNumber(raw, "y");
  if (x === undefined || y === undefined) return undefined;
  return { x, y };
}

function isRegistryScope(value: unknown): value is RegistryScope {
  return value === "Project" || value === "Cluster";
}

function readPullSecret(
  obj: Record<string, unknown> | undefined,
  key: string,
): PullSecretRef | undefined {
  const raw = readRecord(obj, key);
  if (!raw) return undefined;
  const name = readString(raw, "name");
  if (!name) return undefined;
  const scopeVal = raw.scope;
  return isRegistryScope(scopeVal) ? { name, scope: scopeVal } : { name };
}

function readSource(
  obj: Record<string, unknown> | undefined,
  key: string,
): Source | undefined {
  const raw = readRecord(obj, key);
  if (!raw) return undefined;
  const config = readRecord(raw, "config");
  if (!config) return undefined;
  const repo = readString(config, "repo") ?? "";
  const image = readString(config, "image") ?? "";
  const tag = readString(config, "tag");
  const pullSecret = readPullSecret(config, "pullSecret");
  return {
    type: "github",
    config: {
      repo,
      image,
      ...(tag !== undefined ? { tag } : {}),
      ...(pullSecret !== undefined ? { pullSecret } : {}),
    },
  };
}

function readHealthCheck(
  obj: Record<string, unknown> | undefined,
  key: string,
): HealthCheck | undefined {
  const raw = readRecord(obj, key);
  if (!raw) return undefined;
  const path = readString(raw, "path");
  if (!path) return undefined;
  const port = readNumber(raw, "port");
  return port !== undefined ? { path, port } : { path };
}

function readResources(
  obj: Record<string, unknown> | undefined,
  key: string,
): Resources | undefined {
  const raw = readRecord(obj, key);
  if (!raw) return undefined;
  const cpu = readString(raw, "cpu");
  const memory = readString(raw, "memory");
  if (cpu === undefined && memory === undefined) return undefined;
  return {
    ...(cpu !== undefined ? { cpu } : {}),
    ...(memory !== undefined ? { memory } : {}),
  };
}

function isComponentOutput(value: unknown): value is ComponentOutput {
  return (
    value === "host" ||
    value === "port" ||
    value === "internalUrl" ||
    value === "url"
  );
}

function readEnvVars(
  obj: Record<string, unknown> | undefined,
  key: string,
): EnvVar[] | undefined {
  if (!obj) return undefined;
  const val = obj[key];
  if (!Array.isArray(val)) return undefined;
  const out: EnvVar[] = [];
  for (const item of val) {
    if (!isRecord(item)) continue;
    const name = readString(item, "name");
    if (!name) continue;
    const entry: EnvVar = { name };
    const value = readString(item, "value");
    if (value !== undefined) {
      entry.value = value;
    }
    const valueFrom = readRecord(item, "valueFrom");
    if (valueFrom) {
      const compRef = readRecord(valueFrom, "componentRef");
      const secRef = readRecord(valueFrom, "secretRef");
      if (compRef) {
        const refName = readString(compRef, "name");
        const refOutput = compRef.output;
        if (refName && isComponentOutput(refOutput)) {
          entry.valueFrom = {
            componentRef: { name: refName, output: refOutput },
          };
        }
      } else if (secRef) {
        const refKey = readString(secRef, "key");
        if (refKey) {
          const refName = readString(secRef, "name");
          const refScopeRaw = readString(secRef, "scope");
          const refStore = readString(secRef, "store");
          const parsedRef: SecretKeyRef = { key: refKey };
          if (refName) parsedRef.name = refName;
          if (
            refScopeRaw === "instance" ||
            refScopeRaw === "environment" ||
            refScopeRaw === "project" ||
            refScopeRaw === "store"
          ) {
            parsedRef.scope = refScopeRaw;
          }
          if (refStore) parsedRef.store = refStore;
          entry.valueFrom = { secretRef: parsedRef };
        }
      }
    }
    out.push(entry);
  }
  return out;
}

function readRelease(
  obj: Record<string, unknown> | undefined,
  key: string,
): Release | undefined {
  const raw = readRecord(obj, key);
  if (!raw) return undefined;
  const typeVal = raw.type;
  if (typeVal !== "track" && typeVal !== "pin") return undefined;
  const config = readRecord(raw, "config");
  const tag = readString(config, "tag");
  const digest = readString(config, "digest");
  if (tag !== undefined || digest !== undefined) {
    return {
      type: typeVal,
      config: {
        ...(tag !== undefined ? { tag } : {}),
        ...(digest !== undefined ? { digest } : {}),
      },
    };
  }
  return { type: typeVal };
}

// ─── Indexing & lookup ──────────────────────────────────────────────

function changeKey(kind: StagedChangeKind, name: string): string {
  return `${kind}:${name}`;
}

export interface IndexChangesArgs {
  changes: readonly StagedChange[];
}

function indexChanges({
  changes,
}: IndexChangesArgs): Map<string, StagedChange> {
  const map = new Map<string, StagedChange>();
  for (const change of changes) {
    map.set(changeKey(change.kind, change.name), change);
  }
  return map;
}

export interface FindChangeArgs {
  changes: readonly StagedChange[];
  kind: StagedChangeKind;
  name: string;
}

function findChange({
  changes,
  kind,
  name,
}: FindChangeArgs): StagedChange | undefined {
  return changes.find((c) => c.kind === kind && c.name === name);
}

export interface GetComponentStagedOpArgs {
  name: string;
  changes: readonly StagedChange[];
}

function getComponentStagedOp({
  name,
  changes,
}: GetComponentStagedOpArgs): StagedChangeOp | undefined {
  const compChange = findChange({ changes, kind: "component", name });
  if (compChange) return compChange.operation;
  const instChange = findChange({ changes, kind: "instance", name });
  if (instChange) return "update";
  return undefined;
}

export interface ResolveSecretStageOpArgs {
  name: string;
  liveSecretNames: ReadonlySet<string>;
  changes: readonly StagedChange[];
}

function resolveSecretStageOp({
  name,
  liveSecretNames,
  changes,
}: ResolveSecretStageOpArgs): StagedChangeOp {
  if (liveSecretNames.has(name)) return "update";
  const existing = findChange({ changes, kind: "secret", name });
  return existing?.operation === "create" ? "update" : "create";
}

// ─── Effective resource preview merging ─────────────────────────────

export interface SynthesizeStagedComponentArgs {
  change: StagedChange;
}

function synthesizeStagedComponent({
  change,
}: SynthesizeStagedComponentArgs): Component {
  const patch = change.patch;
  const displayName = readString(patch, "displayName");
  const position = readPosition(patch, "position");
  const plugin = readString(patch, "plugin");
  const componentType = readString(patch, "componentType");
  const provider = readString(patch, "provider");
  const schemaVersion = readNumber(patch, "schemaVersion");
  const settings = readRecord(patch, "settings");
  const source = readSource(patch, "source");
  const port = readNumber(patch, "port");
  const healthCheck = readHealthCheck(patch, "healthCheck");
  const replicas = readNumber(patch, "replicas");
  const resources = readResources(patch, "resources");
  const env = readEnvVars(patch, "env");

  return {
    name: change.name,
    createdAt: change.updatedAt ?? "",
    ...(position ? { position } : {}),
    spec: {
      ...(displayName !== undefined ? { displayName } : {}),
      ...(plugin !== undefined ? { plugin } : {}),
      ...(componentType !== undefined ? { componentType } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
      ...(settings !== undefined ? { settings } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(healthCheck !== undefined ? { healthCheck } : {}),
      ...(replicas !== undefined ? { replicas } : {}),
      ...(resources !== undefined ? { resources } : {}),
      ...(env !== undefined ? { env } : {}),
    },
    status: {},
  };
}

export interface ApplyComponentPatchArgs {
  component: Component;
  patch?: Record<string, unknown>;
}

function applyComponentPatch({
  component,
  patch,
}: ApplyComponentPatchArgs): Component {
  if (!patch) return component;

  const displayName = readString(patch, "displayName");
  const position = readPosition(patch, "position");
  const schemaVersion = readNumber(patch, "schemaVersion");
  const settings = readRecord(patch, "settings");
  const source = readSource(patch, "source");
  const port = readNumber(patch, "port");
  const healthCheck = readHealthCheck(patch, "healthCheck");
  const clearHealthCheck = readBoolean(patch, "clearHealthCheck");
  const replicas = readNumber(patch, "replicas");
  const resources = readResources(patch, "resources");
  const clearResources = readBoolean(patch, "clearResources");
  const env = readEnvVars(patch, "env");

  return {
    ...component,
    position: position ?? component.position,
    spec: {
      ...component.spec,
      ...(displayName !== undefined ? { displayName } : {}),
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
      ...(settings !== undefined ? { settings } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(clearHealthCheck
        ? { healthCheck: undefined }
        : healthCheck !== undefined
          ? { healthCheck }
          : {}),
      ...(replicas !== undefined ? { replicas } : {}),
      ...(clearResources
        ? { resources: undefined }
        : resources !== undefined
          ? { resources }
          : {}),
      ...(env !== undefined ? { env } : {}),
    },
  };
}

export interface MergeComponentsArgs {
  live: readonly Component[];
  changes: readonly StagedChange[];
}

function mergeComponents({ live, changes }: MergeComponentsArgs): Component[] {
  const byName = new Map<string, Component>();
  for (const comp of live) {
    const staged = findChange({ changes, kind: "component", name: comp.name });
    if (staged && staged.operation !== "delete") {
      byName.set(
        comp.name,
        applyComponentPatch({ component: comp, patch: staged.patch }),
      );
    } else {
      byName.set(comp.name, comp);
    }
  }

  for (const change of changes) {
    if (change.kind !== "component" || change.operation !== "create") continue;
    if (byName.has(change.name)) continue;
    byName.set(change.name, synthesizeStagedComponent({ change }));
  }

  return Array.from(byName.values()).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}

export interface ApplyInstancePatchArgs {
  instance?: Instance;
  patch?: Record<string, unknown>;
}

function applyInstancePatch({
  instance,
  patch,
}: ApplyInstancePatchArgs): Instance | undefined {
  if (!instance) return undefined;
  if (!patch) return instance;

  const release = readRelease(patch, "release");
  const schemaVersion = readNumber(patch, "schemaVersion");
  const settings = readRecord(patch, "settings");
  const clearSettings = readBoolean(patch, "clearSettings");
  const replicas = readNumber(patch, "replicas");
  const clearReplicas = readBoolean(patch, "clearReplicas");
  const resources = readResources(patch, "resources");
  const clearResources = readBoolean(patch, "clearResources");
  const env = readEnvVars(patch, "env");
  const domains = readStringArray(patch, "domains");

  return {
    ...instance,
    spec: {
      ...instance.spec,
      ...(release !== undefined ? { release } : {}),
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
      ...(clearSettings
        ? { settings: undefined }
        : settings !== undefined
          ? { settings }
          : {}),
      ...(clearReplicas
        ? { replicas: undefined }
        : replicas !== undefined
          ? { replicas }
          : {}),
      ...(clearResources
        ? { resources: undefined }
        : resources !== undefined
          ? { resources }
          : {}),
      ...(env !== undefined ? { env } : {}),
      ...(domains !== undefined ? { domains } : {}),
    },
  };
}

export interface MergeInstancesArgs {
  live: readonly Instance[];
  changes: readonly StagedChange[];
}

function mergeInstances({
  live,
  changes,
}: MergeInstancesArgs): Map<string, Instance> {
  const map = new Map<string, Instance>();
  for (const inst of live) {
    const staged = findChange({ changes, kind: "instance", name: inst.name });
    const effective =
      staged && staged.operation !== "delete"
        ? applyInstancePatch({ instance: inst, patch: staged.patch })
        : inst;
    if (effective) {
      map.set(inst.name, effective);
    }
  }
  return map;
}

export type StagedVarState = "added" | "modified" | "removing";

export interface MergedEnvVarRow {
  envVar: EnvVar;
  stagedState?: StagedVarState;
}

export interface MergeEnvironmentVariablesArgs {
  live: readonly EnvVar[];
  changes: readonly StagedChange[];
  envName: string;
}

export interface MergeEnvironmentVariablesResult {
  effective: EnvVar[];
  rows: MergedEnvVarRow[];
  stagedChange?: StagedChange;
}

function envVarSignature(v: EnvVar): string {
  if (v.value !== undefined) return `v:${v.value}`;
  if (v.valueFrom?.componentRef) {
    return `c:${v.valueFrom.componentRef.name}.${v.valueFrom.componentRef.output}`;
  }
  if (v.valueFrom?.secretRef) {
    const r = v.valueFrom.secretRef;
    return `s:${r.store ?? ""}:${r.scope ?? ""}:${r.name ?? ""}/${r.key}`;
  }
  return "";
}

function envVarsEqual(a: readonly EnvVar[], b: readonly EnvVar[]): boolean {
  if (a.length !== b.length) return false;
  const mapA = new Map(a.map((item) => [item.name, envVarSignature(item)]));
  for (const item of b) {
    if (!mapA.has(item.name)) return false;
    if (mapA.get(item.name) !== envVarSignature(item)) return false;
  }
  return true;
}

function mergeEnvironmentVariables({
  live,
  changes,
  envName,
}: MergeEnvironmentVariablesArgs): MergeEnvironmentVariablesResult {
  const stagedChange =
    findChange({ changes, kind: "environment", name: envName }) ??
    changes.find((c) => c.kind === "environment");
  const stagedVars = readEnvVars(stagedChange?.patch, "variables");
  if (!stagedVars) {
    return {
      effective: [...live],
      rows: live.map((envVar) => ({ envVar })),
      stagedChange,
    };
  }

  const liveByName = new Map(live.map((v) => [v.name, v]));
  const stagedByName = new Map(stagedVars.map((v) => [v.name, v]));
  const rows: MergedEnvVarRow[] = [];

  for (const v of stagedVars) {
    const prev = liveByName.get(v.name);
    if (!prev) {
      rows.push({ envVar: v, stagedState: "added" });
    } else if (envVarSignature(prev) !== envVarSignature(v)) {
      rows.push({ envVar: v, stagedState: "modified" });
    } else {
      rows.push({ envVar: v });
    }
  }

  for (const v of live) {
    if (!stagedByName.has(v.name)) {
      rows.push({ envVar: v, stagedState: "removing" });
    }
  }

  return {
    effective: stagedVars,
    rows,
    stagedChange,
  };
}

export interface MergedSecretRow {
  secretKey: SecretKey;
  stagedOp?: StagedChangeOp;
}

export interface MergeSecretsArgs {
  live: readonly SecretKey[];
  changes: readonly StagedChange[];
}

export interface MergeInstanceSecretsArgs {
  instance: string;
  live: readonly SecretKey[];
  changes: readonly StagedChange[];
}

function mergeSecrets({ live, changes }: MergeSecretsArgs): MergedSecretRow[] {
  const byKey = new Map<string, MergedSecretRow>();
  for (const secretKey of live) {
    byKey.set(secretKey.key, { secretKey });
  }

  for (const change of changes) {
    if (change.kind !== "secret") continue;
    const existing = byKey.get(change.name);
    if (change.operation === "delete") {
      if (existing) {
        byKey.set(change.name, {
          secretKey: existing.secretKey,
          stagedOp: "delete",
        });
      }
      continue;
    }
    if (existing) {
      byKey.set(change.name, {
        secretKey: existing.secretKey,
        stagedOp: "update",
      });
    } else {
      byKey.set(change.name, {
        secretKey: {
          key: change.name,
          scope: "environment",
          updatedAt: change.updatedAt,
        },
        stagedOp: "create",
      });
    }
  }

  return Array.from(byKey.values()).sort((a, b) =>
    a.secretKey.key.localeCompare(b.secretKey.key),
  );
}

function mergeInstanceSecrets({
  instance,
  live,
  changes,
}: MergeInstanceSecretsArgs): MergedSecretRow[] {
  const byKey = new Map<string, MergedSecretRow>();
  for (const secretKey of live) {
    byKey.set(secretKey.key, { secretKey });
  }

  const prefix = `${instance}:`;
  for (const change of changes) {
    if (change.kind !== "instanceSecret" || !change.name.startsWith(prefix)) {
      continue;
    }
    const key = change.name.slice(prefix.length);
    if (!key) continue;
    const existing = byKey.get(key);
    if (change.operation === "delete") {
      if (existing) {
        byKey.set(key, { secretKey: existing.secretKey, stagedOp: "delete" });
      }
      continue;
    }
    if (existing) {
      byKey.set(key, { secretKey: existing.secretKey, stagedOp: "update" });
    } else {
      byKey.set(key, {
        secretKey: { key, scope: "instance", updatedAt: change.updatedAt },
        stagedOp: "create",
      });
    }
  }

  return Array.from(byKey.values()).sort((a, b) =>
    a.secretKey.key.localeCompare(b.secretKey.key),
  );
}

// ─── Structured diff builder ────────────────────────────────────────

export interface DiffRow {
  field: string;
  before?: string;
  after?: string;
  masked?: boolean;
}

export interface BuildDiffRowsArgs {
  change: StagedChange;
  liveComponent?: Component;
  liveInstance?: Instance;
  liveEnvironment?: Environment;
  liveSecret?: SecretKey;
}

function formatValue(val: unknown): string {
  if (val === undefined || val === null) return "none";
  if (typeof val === "string") return val || '""';
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) {
    if (val.length === 0) return "[]";
    if (val.every((item) => typeof item === "string")) {
      return val.join(", ");
    }
    return JSON.stringify(val);
  }
  return JSON.stringify(val);
}

function formatEnvVar(v: EnvVar): string {
  if (v.value !== undefined) return v.value || '""';
  if (v.valueFrom?.componentRef) {
    return `${v.valueFrom.componentRef.name}.${v.valueFrom.componentRef.output}`;
  }
  if (v.valueFrom?.secretRef) {
    const r = v.valueFrom.secretRef;
    if (r.name) return `secret:${r.name}/${r.key}`;
    if (r.scope) return `secret:${r.key} (${r.scope})`;
    return `secret:${r.key}`;
  }
  return "";
}

function diffEnvVars(
  before: readonly EnvVar[],
  after: readonly EnvVar[],
  prefix: string,
): DiffRow[] {
  const rows: DiffRow[] = [];
  const beforeMap = new Map(before.map((v) => [v.name, v]));
  const afterMap = new Map(after.map((v) => [v.name, v]));
  const names = Array.from(
    new Set([...beforeMap.keys(), ...afterMap.keys()]),
  ).sort((a, b) => a.localeCompare(b));

  for (const name of names) {
    const b = beforeMap.get(name);
    const a = afterMap.get(name);
    if (!b && a) {
      rows.push({ field: `${prefix}${name}`, after: formatEnvVar(a) });
    } else if (b && !a) {
      rows.push({
        field: `${prefix}${name}`,
        before: formatEnvVar(b),
        after: "(removed)",
      });
    } else if (b && a && envVarSignature(b) !== envVarSignature(a)) {
      rows.push({
        field: `${prefix}${name}`,
        before: formatEnvVar(b),
        after: formatEnvVar(a),
      });
    }
  }
  return rows;
}

function diffSettings(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
): DiffRow[] {
  const rows: DiffRow[] = [];
  const prev = before ?? {};
  const keys = Array.from(
    new Set([...Object.keys(prev), ...Object.keys(after)]),
  ).sort((a, b) => a.localeCompare(b));

  for (const key of keys) {
    const bVal = prev[key];
    const aVal = after[key];
    const bStr = bVal === undefined ? undefined : formatValue(bVal);
    const aStr = aVal === undefined ? undefined : formatValue(aVal);
    if (bStr === aStr) continue;
    rows.push({
      field: `settings.${key}`,
      before: bStr,
      after: aStr ?? "(removed)",
    });
  }
  return rows;
}

function formatRelease(release?: Release): string {
  if (!release) return "inherit";
  if (release.type === "pin") {
    const digest = release.config?.digest ?? "";
    const short = digest.replace(/^sha256:/, "").slice(0, 12);
    return short ? `pin ${short}` : "pin";
  }
  return release.config?.tag ? `track ${release.config.tag}` : "track (inherit)";
}

function buildDiffRows({
  change,
  liveComponent,
  liveInstance,
  liveEnvironment,
  liveSecret,
}: BuildDiffRowsArgs): DiffRow[] {
  const patch = change.patch;

  if (change.kind === "secret" || change.kind === "instanceSecret") {
    const label =
      change.kind === "instanceSecret"
        ? change.name.replace(":", " / ")
        : change.name;
    if (change.operation === "delete") {
      const reverts = Boolean(liveSecret?.overridesProject);
      return [
        {
          field: label,
          before: "••••••••",
          after: reverts ? "(reverted to project)" : "(deleted)",
          masked: true,
        },
      ];
    }
    if (change.operation === "update") {
      return [
        {
          field: label,
          before: "••••••••",
          after: "••••••••",
          masked: true,
        },
      ];
    }
    return [
      {
        field: label,
        after: "••••••••",
        masked: true,
      },
    ];
  }

  if (change.kind === "environment") {
    const rows: DiffRow[] = [];
    const nextDisplayName = readString(patch, "displayName");
    if (
      nextDisplayName !== undefined &&
      nextDisplayName !== (liveEnvironment?.spec.displayName ?? "")
    ) {
      rows.push({
        field: "displayName",
        before: liveEnvironment?.spec.displayName || undefined,
        after: nextDisplayName || "(cleared)",
      });
    }
    const nextVars = readEnvVars(patch, "variables");
    if (nextVars) {
      rows.push(
        ...diffEnvVars(liveEnvironment?.spec.variables ?? [], nextVars, ""),
      );
    }
    return rows;
  }

  if (change.kind === "component") {
    if (change.operation === "delete") {
      return [
        {
          field: "component",
          before: liveComponent?.spec.displayName || change.name,
          after: "(deleted)",
        },
      ];
    }

    if (change.operation === "create") {
      const rows: DiffRow[] = [];
      const displayName = readString(patch, "displayName");
      if (displayName) rows.push({ field: "displayName", after: displayName });
      const plugin = readString(patch, "plugin");
      const componentType = readString(patch, "componentType");
      if (plugin || componentType) {
        rows.push({
          field: "type",
          after: [plugin, componentType].filter(Boolean).join("/"),
        });
      }
      const source = readSource(patch, "source");
      if (source) {
        if (source.config.repo) {
          rows.push({ field: "repo", after: source.config.repo });
        }
        if (source.config.image) {
          rows.push({
            field: "image",
            after: `${source.config.image}:${source.config.tag || "latest"}`,
          });
        }
      }
      const port = readNumber(patch, "port");
      if (port !== undefined) rows.push({ field: "port", after: String(port) });
      const replicas = readNumber(patch, "replicas");
      if (replicas !== undefined) {
        rows.push({ field: "replicas", after: String(replicas) });
      }
      const healthCheck = readHealthCheck(patch, "healthCheck");
      if (healthCheck) {
        rows.push({ field: "healthCheck", after: healthCheck.path });
      }
      const settings = readRecord(patch, "settings");
      if (settings) {
        for (const [k, v] of Object.entries(settings)) {
          if (v !== undefined) {
            rows.push({ field: `settings.${k}`, after: formatValue(v) });
          }
        }
      }
      const env = readEnvVars(patch, "env");
      if (env && env.length > 0) {
        for (const v of env) {
          rows.push({ field: `env.${v.name}`, after: formatEnvVar(v) });
        }
      }
      return rows;
    }

    // component update
    const rows: DiffRow[] = [];
    const displayName = readString(patch, "displayName");
    if (
      displayName !== undefined &&
      displayName !== (liveComponent?.spec.displayName ?? "")
    ) {
      rows.push({
        field: "displayName",
        before: liveComponent?.spec.displayName || "(none)",
        after: displayName || "(none)",
      });
    }

    const source = readSource(patch, "source");
    if (source) {
      const prevCfg = liveComponent?.spec.source?.config;
      if (source.config.repo !== (prevCfg?.repo ?? "")) {
        rows.push({
          field: "repo",
          before: prevCfg?.repo || undefined,
          after: source.config.repo,
        });
      }
      const prevImg = prevCfg
        ? `${prevCfg.image}:${prevCfg.tag || "latest"}`
        : undefined;
      const nextImg = `${source.config.image}:${source.config.tag || "latest"}`;
      if (nextImg !== prevImg) {
        rows.push({ field: "image", before: prevImg, after: nextImg });
      }
      const prevPull = prevCfg?.pullSecret?.name;
      const nextPull = source.config.pullSecret?.name;
      if (prevPull !== nextPull) {
        rows.push({
          field: "pullSecret",
          before: prevPull ?? "(none)",
          after: nextPull ?? "(none)",
        });
      }
    }

    const port = readNumber(patch, "port");
    if (port !== undefined && port !== liveComponent?.spec.port) {
      rows.push({
        field: "port",
        before:
          liveComponent?.spec.port !== undefined
            ? String(liveComponent.spec.port)
            : undefined,
        after: String(port),
      });
    }

    const replicas = readNumber(patch, "replicas");
    if (replicas !== undefined && replicas !== liveComponent?.spec.replicas) {
      rows.push({
        field: "replicas",
        before:
          liveComponent?.spec.replicas !== undefined
            ? String(liveComponent.spec.replicas)
            : undefined,
        after: String(replicas),
      });
    }

    const clearHealthCheck = readBoolean(patch, "clearHealthCheck");
    const healthCheck = readHealthCheck(patch, "healthCheck");
    if (clearHealthCheck && liveComponent?.spec.healthCheck?.path) {
      rows.push({
        field: "healthCheck",
        before: liveComponent.spec.healthCheck.path,
        after: "(removed)",
      });
    } else if (
      healthCheck &&
      healthCheck.path !== liveComponent?.spec.healthCheck?.path
    ) {
      rows.push({
        field: "healthCheck",
        before: liveComponent?.spec.healthCheck?.path,
        after: healthCheck.path,
      });
    }

    const clearResources = readBoolean(patch, "clearResources");
    const resources = readResources(patch, "resources");
    if (
      clearResources &&
      (liveComponent?.spec.resources?.cpu ||
        liveComponent?.spec.resources?.memory)
    ) {
      rows.push({
        field: "resources",
        before: [
          liveComponent.spec.resources?.cpu &&
            `cpu ${liveComponent.spec.resources.cpu}`,
          liveComponent.spec.resources?.memory &&
            `mem ${liveComponent.spec.resources.memory}`,
        ]
          .filter(Boolean)
          .join(", "),
        after: "(cleared)",
      });
    } else if (resources) {
      if (resources.cpu !== liveComponent?.spec.resources?.cpu) {
        rows.push({
          field: "resources.cpu",
          before: liveComponent?.spec.resources?.cpu ?? "(default)",
          after: resources.cpu ?? "(default)",
        });
      }
      if (resources.memory !== liveComponent?.spec.resources?.memory) {
        rows.push({
          field: "resources.memory",
          before: liveComponent?.spec.resources?.memory ?? "(default)",
          after: resources.memory ?? "(default)",
        });
      }
    }

    const settings = readRecord(patch, "settings");
    if (settings) {
      rows.push(...diffSettings(liveComponent?.spec.settings, settings));
    }

    const env = readEnvVars(patch, "env");
    if (env) {
      rows.push(...diffEnvVars(liveComponent?.spec.env ?? [], env, "env."));
    }

    return rows;
  }

  // instance update
  const rows: DiffRow[] = [];
  const release = readRelease(patch, "release");
  if (release) {
    const beforeRel = formatRelease(liveInstance?.spec.release);
    const afterRel = formatRelease(release);
    if (beforeRel !== afterRel) {
      rows.push({ field: "release", before: beforeRel, after: afterRel });
    }
  }

  const clearReplicas = readBoolean(patch, "clearReplicas");
  const replicas = readNumber(patch, "replicas");
  if (clearReplicas && liveInstance?.spec.replicas !== undefined) {
    rows.push({
      field: "replicas",
      before: String(liveInstance.spec.replicas),
      after: "(inherit)",
    });
  } else if (
    replicas !== undefined &&
    replicas !== liveInstance?.spec.replicas
  ) {
    rows.push({
      field: "replicas",
      before:
        liveInstance?.spec.replicas !== undefined
          ? String(liveInstance.spec.replicas)
          : "(inherit)",
      after: String(replicas),
    });
  }

  const domains = readStringArray(patch, "domains");
  if (domains) {
    const prevDomains = (liveInstance?.spec.domains ?? []).join(", ");
    const nextDomains = domains.join(", ");
    if (prevDomains !== nextDomains) {
      rows.push({
        field: "domains",
        before: prevDomains || "(none)",
        after: nextDomains || "(none)",
      });
    }
  }

  const clearResources = readBoolean(patch, "clearResources");
  const resources = readResources(patch, "resources");
  if (clearResources) {
    if (
      liveInstance?.spec.resources?.cpu ||
      liveInstance?.spec.resources?.memory
    ) {
      rows.push({
        field: "resources",
        before: [
          liveInstance.spec.resources?.cpu &&
            `cpu ${liveInstance.spec.resources.cpu}`,
          liveInstance.spec.resources?.memory &&
            `mem ${liveInstance.spec.resources.memory}`,
        ]
          .filter(Boolean)
          .join(", "),
        after: "(inherit)",
      });
    }
  } else if (resources) {
    if (resources.cpu !== liveInstance?.spec.resources?.cpu) {
      rows.push({
        field: "resources.cpu",
        before: liveInstance?.spec.resources?.cpu ?? "(inherit)",
        after: resources.cpu ?? "(inherit)",
      });
    }
    if (resources.memory !== liveInstance?.spec.resources?.memory) {
      rows.push({
        field: "resources.memory",
        before: liveInstance?.spec.resources?.memory ?? "(inherit)",
        after: resources.memory ?? "(inherit)",
      });
    }
  }

  const clearSettings = readBoolean(patch, "clearSettings");
  const settings = readRecord(patch, "settings");
  if (clearSettings) {
    if (liveInstance?.spec.settings) {
      rows.push(...diffSettings(liveInstance.spec.settings, {}));
    }
  } else if (settings) {
    rows.push(...diffSettings(liveInstance?.spec.settings, settings));
  }

  const env = readEnvVars(patch, "env");
  if (env) {
    rows.push(...diffEnvVars(liveInstance?.spec.env ?? [], env, "env."));
  }

  return rows;
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  if (ms < 45_000) return "just now";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

export const changesetUtils = {
  indexChanges,
  findChange,
  getComponentStagedOp,
  resolveSecretStageOp,
  synthesizeStagedComponent,
  applyComponentPatch,
  mergeComponents,
  applyInstancePatch,
  mergeInstances,
  mergeEnvironmentVariables,
  mergeSecrets,
  mergeInstanceSecrets,
  envVarsEqual,
  buildDiffRows,
  formatRelativeTime,
};
