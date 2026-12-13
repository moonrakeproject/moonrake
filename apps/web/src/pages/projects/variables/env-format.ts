import type {
  MergedEnvVarRow,
  MergedSecretRow,
} from "../../../components/changeset/utils.ts";
import type {
  EnvVar,
  SecretKey,
  SharedSecretKey,
} from "../../../lib/api/types.ts";

export interface UnifiedVariableRow {
  name: string;
  value: string;
  scope: "environment" | "project";
  stagedState?: MergedEnvVarRow["stagedState"];
  overridesProject: boolean;
  projectValue?: string;
}

export interface UnifiedSecretRow {
  key: string;
  scope: "environment" | "project" | "store";
  store?: string;
  storeDisplayName?: string;
  stagedOp?: MergedSecretRow["stagedOp"];
  overridesProject: boolean;
  overridesStore?: string;
  ambiguousStores?: string[];
  updatedAt?: string;
}

export interface MergeUnifiedVariablesArgs {
  projectVars: readonly EnvVar[];
  envVarRows: readonly MergedEnvVarRow[];
}

export interface MergeUnifiedSecretsArgs {
  projectSecrets: readonly SecretKey[];
  envSecretRows: readonly MergedSecretRow[];
  sharedSecrets?: readonly SharedSecretKey[];
}

export interface UpsertEnvVarsArgs {
  current: readonly EnvVar[];
  incoming: readonly EnvVar[];
}

export interface OrderWithRecentArgs<T> {
  items: readonly T[];
  recentKeys: readonly string[];
  getKey: (item: T) => string;
}

function mergeUnifiedVariables({
  projectVars,
  envVarRows,
}: MergeUnifiedVariablesArgs): UnifiedVariableRow[] {
  const projectMap = new Map<string, string>();
  for (const v of projectVars) {
    projectMap.set(v.name, v.value ?? "");
  }

  const rows: UnifiedVariableRow[] = [];
  const envNames = new Set<string>();

  for (const row of envVarRows) {
    envNames.add(row.envVar.name);
    const projectValue = projectMap.get(row.envVar.name);
    rows.push({
      name: row.envVar.name,
      value: row.envVar.value ?? "",
      scope: "environment",
      stagedState: row.stagedState,
      overridesProject: projectValue !== undefined,
      projectValue,
    });
  }

  for (const v of projectVars) {
    if (envNames.has(v.name)) continue;
    rows.push({
      name: v.name,
      value: v.value ?? "",
      scope: "project",
      overridesProject: false,
    });
  }

  rows.sort((a, b) => a.name.localeCompare(b.name));
  return rows;
}

function mergeUnifiedSecrets({
  projectSecrets,
  envSecretRows,
  sharedSecrets = [],
}: MergeUnifiedSecretsArgs): UnifiedSecretRow[] {
  const projectKeySet = new Set(projectSecrets.map((s) => s.key));
  const sharedByKey = new Map<string, SharedSecretKey[]>();
  for (const s of sharedSecrets) {
    const list = sharedByKey.get(s.key);
    if (list) list.push(s);
    else sharedByKey.set(s.key, [s]);
  }

  const rows: UnifiedSecretRow[] = [];
  const envKeys = new Set<string>();
  const projKeys = new Set<string>();

  for (const row of envSecretRows) {
    envKeys.add(row.secretKey.key);
    const overridesProject =
      Boolean(row.secretKey.overridesProject) ||
      projectKeySet.has(row.secretKey.key);
    const sharedMatches = sharedByKey.get(row.secretKey.key);
    const overridesStore =
      !overridesProject && sharedMatches && sharedMatches.length > 0
        ? sharedMatches.map((m) => m.store).join(", ")
        : undefined;
    rows.push({
      key: row.secretKey.key,
      scope: "environment",
      stagedOp: row.stagedOp,
      overridesProject,
      overridesStore,
      updatedAt: row.secretKey.updatedAt,
    });
  }

  for (const s of projectSecrets) {
    projKeys.add(s.key);
    if (envKeys.has(s.key)) continue;
    const sharedMatches = sharedByKey.get(s.key);
    const overridesStore =
      sharedMatches && sharedMatches.length > 0
        ? sharedMatches.map((m) => m.store).join(", ")
        : undefined;
    rows.push({
      key: s.key,
      scope: "project",
      overridesProject: false,
      overridesStore,
      updatedAt: s.updatedAt,
    });
  }

  for (const [key, matches] of sharedByKey) {
    if (envKeys.has(key) || projKeys.has(key)) continue;
    const sorted = [...matches].sort((a, b) => a.store.localeCompare(b.store));
    const first = sorted[0];
    if (!first) continue;
    rows.push({
      key,
      scope: "store",
      store: first.store,
      storeDisplayName: first.storeDisplayName,
      overridesProject: false,
      ambiguousStores:
        sorted.length > 1 ? sorted.map((m) => m.store) : undefined,
      updatedAt: first.updatedAt,
    });
  }

  rows.sort((a, b) => a.key.localeCompare(b.key));
  return rows;
}

function parseDotEnv(raw: string): EnvVar[] {
  const map = new Map<string, string>();
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) {
      line = line.slice("export ".length).trim();
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!key) continue;
    let val = line.slice(eqIdx + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'")))
    ) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val
          .replace(/\\n/g, "\n")
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, "\\");
      }
    }
    map.set(key, val);
  }
  return Array.from(map.entries()).map(([name, value]) => ({ name, value }));
}

function upsertEnvVars({ current, incoming }: UpsertEnvVarsArgs): EnvVar[] {
  const incomingMap = new Map<string, string>();
  for (const v of incoming) {
    const name = v.name.trim();
    if (!name) continue;
    incomingMap.set(name, v.value ?? "");
  }
  if (incomingMap.size === 0) return [...current];

  const out: EnvVar[] = [];
  const seen = new Set<string>();
  for (const existing of current) {
    if (incomingMap.has(existing.name)) {
      out.push({ name: existing.name, value: incomingMap.get(existing.name) });
      seen.add(existing.name);
    } else {
      out.push(existing);
    }
  }
  for (const [name, value] of incomingMap) {
    if (!seen.has(name)) {
      out.push({ name, value });
    }
  }
  return out;
}

function orderWithRecent<T>({
  items,
  recentKeys,
  getKey,
}: OrderWithRecentArgs<T>): T[] {
  if (recentKeys.length === 0) return [...items];
  const recentOrder = new Map<string, number>();
  recentKeys.forEach((key, idx) => {
    recentOrder.set(key, idx);
  });
  const base: T[] = [];
  const recent: T[] = [];
  for (const item of items) {
    if (recentOrder.has(getKey(item))) {
      recent.push(item);
    } else {
      base.push(item);
    }
  }
  recent.sort(
    (a, b) =>
      (recentOrder.get(getKey(a)) ?? 0) - (recentOrder.get(getKey(b)) ?? 0),
  );
  return [...base, ...recent];
}

export const variablesEnv = {
  mergeUnifiedVariables,
  mergeUnifiedSecrets,
  parseDotEnv,
  upsertEnvVars,
  orderWithRecent,
};
