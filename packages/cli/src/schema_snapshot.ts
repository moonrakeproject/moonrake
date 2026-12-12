import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { CliError, isRecord, type JsonObject, readNumber } from "./types.ts";

const TS_MIGRATION_FILE_RE = /^v(\d+)_to_v(\d+)\.(ts|mts|js|mjs)$/;

export interface ResolveSnapshotPathArgs {
  pluginDir: string;
  componentType: string;
}

export interface SchemaSnapshotInfo {
  componentType: string;
  schemaVersion: number;
  filePath: string;
  schema: JsonObject;
  hash: string;
}

export interface ReadSnapshotArgs {
  pluginDir: string;
  componentType: string;
}

export interface WriteSnapshotArgs {
  pluginDir: string;
  componentType: string;
  schemaVersion: number;
  schema: JsonObject;
}

export interface MigrationStepFile {
  from: number;
  to: number;
  ext: string;
  fileName: string;
  filePath: string;
}

export interface ListMigrationStepsArgs {
  pluginDir: string;
  componentType: string;
}

export interface VerifyMigrationChainArgs {
  pluginDir: string;
  componentType: string;
  targetVersion: number;
}

export interface MigrationChainVerification {
  valid: boolean;
  steps: MigrationStepFile[];
  error?: string;
}

export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item));
  }
  if (isRecord(value)) {
    const sorted: JsonObject = {};
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeJson(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalJsonString(value: unknown): string {
  return JSON.stringify(canonicalizeJson(value));
}

export function formatCanonicalJson(value: unknown): string {
  return `${JSON.stringify(canonicalizeJson(value), null, 2)}\n`;
}

export function hashJsonSchema(schema: unknown): string {
  return createHash("sha256")
    .update(canonicalJsonString(schema), "utf8")
    .digest("hex");
}

export function resolveSnapshotsDir(pluginDir: string): string {
  return join(pluginDir, ".moonrake", "snapshots");
}

export function resolveSnapshotPath(args: ResolveSnapshotPathArgs): string {
  return join(
    resolveSnapshotsDir(args.pluginDir),
    `${args.componentType}.schema.json`,
  );
}

export function resolveMigrationsRoot(pluginDir: string): string {
  return join(pluginDir, "src", "migrations");
}

function parseSnapshotFile(
  filePath: string,
  componentType: string,
): SchemaSnapshotInfo {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(
      `Failed to read schema snapshot "${filePath}": ${message}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(
      `Invalid JSON in schema snapshot "${filePath}": ${message}`,
    );
  }
  if (!isRecord(parsed)) {
    throw new CliError(
      `Schema snapshot "${filePath}" must contain a JSON object.`,
    );
  }

  // Support structured envelope { schemaVersion, schema } as well as raw JSON Schema objects.
  const embeddedSchema = parsed["schema"];
  const embeddedVersion = readNumber(parsed, "schemaVersion");
  if (isRecord(embeddedSchema) && embeddedVersion !== undefined) {
    return {
      componentType,
      schemaVersion: embeddedVersion,
      filePath,
      schema: embeddedSchema,
      hash: hashJsonSchema(embeddedSchema),
    };
  }

  return {
    componentType,
    schemaVersion: embeddedVersion ?? 1,
    filePath,
    schema: parsed,
    hash: hashJsonSchema(parsed),
  };
}

export function readSnapshot(
  args: ReadSnapshotArgs,
): SchemaSnapshotInfo | undefined {
  const filePath = resolveSnapshotPath(args);
  if (!existsSync(filePath)) {
    return undefined;
  }
  return parseSnapshotFile(filePath, args.componentType);
}

export function writeSnapshot(args: WriteSnapshotArgs): string {
  const filePath = resolveSnapshotPath({
    pluginDir: args.pluginDir,
    componentType: args.componentType,
  });
  mkdirSync(dirname(filePath), { recursive: true });
  const payload = {
    schemaVersion: args.schemaVersion,
    schema: canonicalizeJson(args.schema),
  };
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return filePath;
}

export function listMigrationSteps(
  args: ListMigrationStepsArgs,
): MigrationStepFile[] {
  const dir = join(resolveMigrationsRoot(args.pluginDir), args.componentType);
  if (!existsSync(dir)) {
    return [];
  }
  const entries = readdirSync(dir, { withFileTypes: true });
  const seen = new Map<string, string>();
  const steps: MigrationStepFile[] = [];

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const match = TS_MIGRATION_FILE_RE.exec(entry.name);
    if (!match) {
      continue;
    }
    const fromStr = match[1];
    const toStr = match[2];
    const ext = match[3];
    if (!fromStr || !toStr || !ext) {
      continue;
    }
    const from = Number.parseInt(fromStr, 10);
    const to = Number.parseInt(toStr, 10);
    if (
      !Number.isInteger(from) ||
      !Number.isInteger(to) ||
      from < 1 ||
      to <= from
    ) {
      throw new CliError(
        `Invalid migration filename "${entry.name}" in src/migrations/${args.componentType}: target version must exceed source version.`,
      );
    }
    const key = `${from}->${to}`;
    const duplicate = seen.get(key);
    if (duplicate) {
      throw new CliError(
        `Ambiguous migration for component type "${args.componentType}" v${from}->v${to}: both "${duplicate}" and "${entry.name}" exist.`,
      );
    }
    seen.set(key, entry.name);
    steps.push({
      from,
      to,
      ext,
      fileName: entry.name,
      filePath: join(dir, entry.name),
    });
  }

  steps.sort((a, b) => (a.from !== b.from ? a.from - b.from : a.to - b.to));
  return steps;
}

export function listAllMigrationSteps(
  pluginDir: string,
): Map<string, MigrationStepFile[]> {
  const root = resolveMigrationsRoot(pluginDir);
  const result = new Map<string, MigrationStepFile[]>();
  if (!existsSync(root)) {
    return result;
  }
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const steps = listMigrationSteps({
      pluginDir,
      componentType: entry.name,
    });
    if (steps.length > 0) {
      result.set(entry.name, steps);
    }
  }
  return result;
}

export function verifyMigrationChain(
  args: VerifyMigrationChainArgs,
): MigrationChainVerification {
  if (args.targetVersion <= 1) {
    return { valid: true, steps: [] };
  }

  const steps = listMigrationSteps({
    pluginDir: args.pluginDir,
    componentType: args.componentType,
  });

  const byFrom = new Map<number, MigrationStepFile[]>();
  for (const step of steps) {
    if (step.from >= 1 && step.to <= args.targetVersion) {
      const list = byFrom.get(step.from) ?? [];
      list.push(step);
      byFrom.set(step.from, list);
    }
  }

  const canReachTarget = (start: number): boolean => {
    const visited = new Set<number>([start]);
    const queue: number[] = [start];
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) {
        break;
      }
      if (current === args.targetVersion) {
        return true;
      }
      for (const edge of byFrom.get(current) ?? []) {
        if (!visited.has(edge.to)) {
          visited.add(edge.to);
          queue.push(edge.to);
        }
      }
    }
    return false;
  };

  for (let version = 1; version < args.targetVersion; version++) {
    if (!canReachTarget(version)) {
      return {
        valid: false,
        steps,
        error: `Missing contiguous migration chain for component type "${args.componentType}": no migration file from v${version} to v${args.targetVersion} in src/migrations/${args.componentType}/.`,
      };
    }
  }

  return { valid: true, steps };
}

export const schemaSnapshot = {
  canonicalizeJson,
  canonicalJsonString,
  formatCanonicalJson,
  hashJsonSchema,
  resolveSnapshotsDir,
  resolveSnapshotPath,
  resolveMigrationsRoot,
  readSnapshot,
  writeSnapshot,
  listMigrationSteps,
  listAllMigrationSteps,
  verifyMigrationChain,
};
