import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import {
  CliError,
  isRecord,
  type JsonObject,
  readNumber,
  readString,
} from "./types.ts";

export const MIGRATIONS_JOURNAL_VERSION = "1";
export const MIGRATIONS_JOURNAL_REL_PATH = "meta/_journal.json";

export interface MigrationJournalEntry {
  componentType: string;
  schemaVersion: number;
  tag: string;
  script?: string;
  snapshot?: string;
  when?: number;
}

export interface MigrationJournal {
  version: string;
  entries: MigrationJournalEntry[];
}

export interface ReadJournalArgs {
  pluginDir: string;
}

export interface WriteJournalArgs {
  pluginDir: string;
  journal: MigrationJournal;
}

export interface ReadSnapshotArgs {
  pluginDir: string;
  componentType: string;
  snapshotRelPath?: string;
}

export interface WriteVersionSnapshotArgs {
  pluginDir: string;
  componentType: string;
  schemaVersion: number;
  schema: JsonObject;
}

export interface SchemaSnapshotInfo {
  componentType: string;
  schemaVersion: number;
  filePath: string;
  snapshotRelPath: string;
  schema: JsonObject;
  hash: string;
}

export interface ValidateMigrationsArgs {
  pluginDir: string;
  componentTypes: ReadonlyArray<{
    readonly id: string;
    readonly settingsSchema: JsonObject;
  }>;
  skipSnapshotCheck?: boolean;
}

export interface MigrationsValidationResult {
  hasMigrationsDir: boolean;
  journal?: MigrationJournal;
  schemaVersions: Record<string, number>;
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

export function resolveMigrationsDir(pluginDir: string): string {
  return join(resolve(pluginDir), "migrations");
}

export function resolveJournalPath(pluginDir: string): string {
  return join(resolveMigrationsDir(pluginDir), "meta", "_journal.json");
}

export function formatSnapshotRelPath(
  componentType: string,
  schemaVersion: number,
): string {
  return `meta/${componentType}_v${schemaVersion}.snapshot.json`;
}

export function formatMigrationTag(
  schemaVersion: number,
  slug: string,
): string {
  const padded = String(schemaVersion).padStart(4, "0");
  return `${padded}_${slug}`;
}

export function formatScriptRelPath(
  componentType: string,
  tag: string,
): string {
  return `${componentType}/${tag}.jq`;
}

export function assertSafeRelativeMigrationPath(
  relPath: string,
  label: string,
): string {
  if (relPath.length === 0 || relPath.includes("\0")) {
    throw new CliError(`Invalid ${label}: path must be non-empty.`);
  }
  if (relPath.includes("\\")) {
    throw new CliError(
      `Invalid ${label} "${relPath}": backslashes are not allowed; use POSIX "/" separators.`,
    );
  }
  if (
    relPath.startsWith("/") ||
    isAbsolute(relPath) ||
    /^[a-zA-Z]:/.test(relPath)
  ) {
    throw new CliError(
      `Invalid ${label} "${relPath}": absolute paths are not allowed.`,
    );
  }
  for (const seg of relPath.split("/")) {
    if (seg === "..") {
      throw new CliError(
        `Invalid ${label} "${relPath}": parent directory traversal ("..") is not allowed.`,
      );
    }
  }
  const cleaned = posix.normalize(relPath);
  if (
    cleaned === "." ||
    cleaned === ".." ||
    cleaned.startsWith("../") ||
    cleaned.startsWith("/")
  ) {
    throw new CliError(
      `Invalid ${label} "${relPath}": path escapes migrations directory.`,
    );
  }
  return cleaned;
}

function resolveInsideMigrationsDir(
  migrationsDir: string,
  relPath: string,
  label: string,
): string {
  const cleaned = assertSafeRelativeMigrationPath(relPath, label);
  const absRoot = resolve(migrationsDir);
  const absTarget = resolve(absRoot, ...cleaned.split("/"));
  const rel = relative(absRoot, absTarget);
  if (
    rel === ".." ||
    rel.startsWith(`..${join("a", "b").slice(1, 2)}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    isAbsolute(rel)
  ) {
    throw new CliError(
      `Invalid ${label} "${relPath}": path resolves outside migrations directory.`,
    );
  }
  return absTarget;
}

function parseJournalEntry(raw: unknown, index: number): MigrationJournalEntry {
  if (!isRecord(raw)) {
    throw new CliError(
      `Invalid migration journal: entries[${index}] must be a JSON object.`,
    );
  }
  const componentType = readString(raw, "componentType");
  const schemaVersion = readNumber(raw, "schemaVersion");
  const tag = readString(raw, "tag");
  const script = readString(raw, "script");
  const snapshot = readString(raw, "snapshot");
  const when = readNumber(raw, "when");

  if (!componentType || componentType.trim().length === 0) {
    throw new CliError(
      `Invalid migration journal: entries[${index}].componentType must be a non-empty string.`,
    );
  }
  if (
    schemaVersion === undefined ||
    !Number.isInteger(schemaVersion) ||
    schemaVersion < 1
  ) {
    throw new CliError(
      `Invalid migration journal: entries[${index}].schemaVersion must be a positive integer.`,
    );
  }
  if (!tag || tag.trim().length === 0) {
    throw new CliError(
      `Invalid migration journal: entries[${index}].tag must be a non-empty string.`,
    );
  }

  return {
    componentType,
    schemaVersion,
    tag,
    ...(script !== undefined ? { script } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
    ...(when !== undefined ? { when } : {}),
  };
}

export function readJournal(
  args: ReadJournalArgs,
): MigrationJournal | undefined {
  const journalPath = resolveJournalPath(args.pluginDir);
  if (!existsSync(journalPath)) {
    return undefined;
  }

  let rawText: string;
  try {
    rawText = readFileSync(journalPath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(
      `Failed to read migration journal "${journalPath}": ${message}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(
      `Invalid JSON in migration journal "${journalPath}": ${message}`,
    );
  }

  if (!isRecord(parsed)) {
    throw new CliError(
      `Migration journal "${journalPath}" must contain a JSON object.`,
    );
  }

  const version = readString(parsed, "version") ?? MIGRATIONS_JOURNAL_VERSION;
  const rawEntries = parsed["entries"];
  if (!Array.isArray(rawEntries)) {
    throw new CliError(
      `Migration journal "${journalPath}" must contain an "entries" array.`,
    );
  }

  const entries: MigrationJournalEntry[] = [];
  for (let i = 0; i < rawEntries.length; i++) {
    entries.push(parseJournalEntry(rawEntries[i], i));
  }

  return { version, entries };
}

export function writeJournal(args: WriteJournalArgs): string {
  const journalPath = resolveJournalPath(args.pluginDir);
  mkdirSync(dirname(journalPath), { recursive: true });
  writeFileSync(
    journalPath,
    `${JSON.stringify(args.journal, null, 2)}\n`,
    "utf8",
  );
  return journalPath;
}

export function getLatestJournalEntry(
  journal: MigrationJournal,
  componentType: string,
): MigrationJournalEntry | undefined {
  let latest: MigrationJournalEntry | undefined;
  for (const entry of journal.entries) {
    if (entry.componentType !== componentType) {
      continue;
    }
    if (!latest || entry.schemaVersion > latest.schemaVersion) {
      latest = entry;
    }
  }
  return latest;
}

export function deriveSchemaVersions(
  journal: MigrationJournal | undefined,
  componentTypeIds: readonly string[],
): Record<string, number> {
  const versions: Record<string, number> = {};
  for (const id of componentTypeIds) {
    const latest = journal ? getLatestJournalEntry(journal, id) : undefined;
    versions[id] = latest ? latest.schemaVersion : 1;
  }
  if (journal) {
    for (const entry of journal.entries) {
      const current = versions[entry.componentType] ?? 1;
      if (entry.schemaVersion > current) {
        versions[entry.componentType] = entry.schemaVersion;
      }
    }
  }
  return versions;
}

function parseSnapshotFile(
  filePath: string,
  snapshotRelPath: string,
  componentType: string,
  fallbackVersion: number,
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

  const embeddedSchema = parsed["schema"];
  const embeddedVersion = readNumber(parsed, "schemaVersion");
  if (isRecord(embeddedSchema) && embeddedVersion !== undefined) {
    return {
      componentType,
      schemaVersion: embeddedVersion,
      filePath,
      snapshotRelPath,
      schema: embeddedSchema,
      hash: hashJsonSchema(embeddedSchema),
    };
  }

  return {
    componentType,
    schemaVersion: fallbackVersion,
    filePath,
    snapshotRelPath,
    schema: parsed,
    hash: hashJsonSchema(parsed),
  };
}

export function readSnapshot(
  args: ReadSnapshotArgs,
): SchemaSnapshotInfo | undefined {
  const migrationsDir = resolveMigrationsDir(args.pluginDir);

  if (args.snapshotRelPath) {
    const filePath = resolveInsideMigrationsDir(
      migrationsDir,
      args.snapshotRelPath,
      "migration snapshot",
    );
    if (!existsSync(filePath)) {
      return undefined;
    }
    return parseSnapshotFile(
      filePath,
      args.snapshotRelPath,
      args.componentType,
      1,
    );
  }

  const journal = readJournal({ pluginDir: args.pluginDir });
  if (!journal) {
    return undefined;
  }
  const latest = getLatestJournalEntry(journal, args.componentType);
  if (!latest) {
    return undefined;
  }

  const relPath =
    latest.snapshot ??
    formatSnapshotRelPath(args.componentType, latest.schemaVersion);
  const filePath = resolveInsideMigrationsDir(
    migrationsDir,
    relPath,
    "migration snapshot",
  );
  if (!existsSync(filePath)) {
    return undefined;
  }

  return parseSnapshotFile(
    filePath,
    relPath,
    args.componentType,
    latest.schemaVersion,
  );
}

export function writeVersionSnapshot(args: WriteVersionSnapshotArgs): {
  filePath: string;
  relPath: string;
} {
  const relPath = formatSnapshotRelPath(args.componentType, args.schemaVersion);
  const migrationsDir = resolveMigrationsDir(args.pluginDir);
  const filePath = resolveInsideMigrationsDir(
    migrationsDir,
    relPath,
    "migration snapshot",
  );
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, formatCanonicalJson(args.schema), "utf8");
  return { filePath, relPath };
}

export function validateMigrationJournal(
  args: ValidateMigrationsArgs,
): MigrationsValidationResult {
  const migrationsDir = resolveMigrationsDir(args.pluginDir);
  const hasMigrationsDir = existsSync(migrationsDir);
  const componentTypeIds = args.componentTypes.map((ct) => ct.id);

  if (!hasMigrationsDir) {
    return {
      hasMigrationsDir: false,
      schemaVersions: deriveSchemaVersions(undefined, componentTypeIds),
    };
  }

  const journal = readJournal({ pluginDir: args.pluginDir });
  if (!journal) {
    throw new CliError(
      `Directory "migrations/" exists in "${args.pluginDir}" but "${MIGRATIONS_JOURNAL_REL_PATH}" is missing. Run "moonrake plugin migrate" to initialize the migration journal.`,
    );
  }

  const realRoot = realpathSync(migrationsDir);
  const byType = new Map<string, MigrationJournalEntry[]>();

  for (const entry of journal.entries) {
    const list = byType.get(entry.componentType) ?? [];
    list.push(entry);
    byType.set(entry.componentType, list);

    if (entry.snapshot !== undefined) {
      assertSafeRelativeMigrationPath(
        entry.snapshot,
        `snapshot path for "${entry.componentType}" v${entry.schemaVersion}`,
      );
    }

    if (entry.script !== undefined) {
      const targetPath = resolveInsideMigrationsDir(
        migrationsDir,
        entry.script,
        `migration script for "${entry.componentType}" v${entry.schemaVersion}`,
      );
      if (!existsSync(targetPath)) {
        throw new CliError(
          `Migration script "${entry.script}" referenced by journal entry "${entry.tag}" (v${entry.schemaVersion}) for "${entry.componentType}" does not exist.`,
        );
      }
      const realTarget = realpathSync(targetPath);
      const realRel = relative(realRoot, realTarget);
      if (
        realRel === ".." ||
        realRel.startsWith("../") ||
        realRel.startsWith("..\\") ||
        isAbsolute(realRel)
      ) {
        throw new CliError(
          `Migration script "${entry.script}" resolves outside migrations directory.`,
        );
      }
      const stats = statSync(realTarget);
      if (!stats.isFile()) {
        throw new CliError(
          `Migration script "${entry.script}" is not a regular file.`,
        );
      }
      const scriptContent = readFileSync(realTarget, "utf8");
      if (scriptContent.trim().length === 0) {
        throw new CliError(
          `Migration script "${entry.script}" for "${entry.componentType}" v${entry.schemaVersion} must not be empty.`,
        );
      }
    }
  }

  for (const [componentType, entries] of byType.entries()) {
    const sorted = [...entries].sort(
      (a, b) => a.schemaVersion - b.schemaVersion,
    );
    const seen = new Set<number>();
    for (const entry of sorted) {
      if (seen.has(entry.schemaVersion)) {
        throw new CliError(
          `Duplicate migration journal entry for "${componentType}" schemaVersion v${entry.schemaVersion}.`,
        );
      }
      seen.add(entry.schemaVersion);
    }

    const latest = sorted[sorted.length - 1];
    if (!latest) {
      continue;
    }
    for (let version = 2; version <= latest.schemaVersion; version++) {
      const step = sorted.find((e) => e.schemaVersion === version);
      if (!step) {
        throw new CliError(
          `Missing contiguous migration step for component type "${componentType}" to v${version} (journal reaches v${latest.schemaVersion}).`,
        );
      }
      if (!step.script || step.script.trim().length === 0) {
        throw new CliError(
          `Migration journal entry "${step.tag}" (v${version}) for "${componentType}" is missing a .jq script path.`,
        );
      }
    }
  }

  if (!args.skipSnapshotCheck) {
    for (const ct of args.componentTypes) {
      const latest = getLatestJournalEntry(journal, ct.id);
      if (!latest) {
        continue;
      }
      const snapshotRel =
        latest.snapshot ?? formatSnapshotRelPath(ct.id, latest.schemaVersion);
      const snapshot = readSnapshot({
        pluginDir: args.pluginDir,
        componentType: ct.id,
        snapshotRelPath: snapshotRel,
      });
      if (!snapshot) {
        throw new CliError(
          `Missing schema snapshot "${snapshotRel}" for component type "${ct.id}" v${latest.schemaVersion}. Run 'moonrake plugin migrate' to regenerate snapshots.`,
        );
      }
      const currentHash = hashJsonSchema(ct.settingsSchema);
      if (snapshot.hash !== currentHash) {
        throw new CliError(
          `Schema for component type '${ct.id}' changed without a migration. Run 'moonrake plugin migrate' and commit the generated migration.`,
        );
      }
    }
  }

  return {
    hasMigrationsDir: true,
    journal,
    schemaVersions: deriveSchemaVersions(journal, componentTypeIds),
  };
}

export const schemaSnapshot = {
  canonicalizeJson,
  canonicalJsonString,
  formatCanonicalJson,
  hashJsonSchema,
  resolveMigrationsDir,
  resolveJournalPath,
  formatSnapshotRelPath,
  formatMigrationTag,
  formatScriptRelPath,
  assertSafeRelativeMigrationPath,
  readJournal,
  writeJournal,
  getLatestJournalEntry,
  deriveSchemaVersions,
  readSnapshot,
  writeVersionSnapshot,
  validateMigrationJournal,
};
