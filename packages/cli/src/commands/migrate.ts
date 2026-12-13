import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { migrateDiff } from "../migrate_diff.ts";
import { pluginLoader } from "../plugin_loader.ts";
import {
  MIGRATIONS_JOURNAL_VERSION,
  type MigrationJournal,
  schemaSnapshot,
} from "../schema_snapshot.ts";
import { CliError, type CliRuntime } from "../types.ts";
import { cliUi } from "../ui.ts";

export interface MigrateCommandArgs {
  runtime: CliRuntime;
  dir?: string;
  yes?: boolean;
  noRenames?: boolean;
  nonInteractive?: boolean;
  empty?: string;
  name?: string;
}

function writeMigrationScript(
  pluginDir: string,
  scriptRelPath: string,
  content: string,
): string {
  const cleaned = schemaSnapshot.assertSafeRelativeMigrationPath(
    scriptRelPath,
    "migration script",
  );
  const fullPath = join(
    schemaSnapshot.resolveMigrationsDir(pluginDir),
    ...cleaned.split("/"),
  );
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
  return fullPath;
}

async function run(args: MigrateCommandArgs): Promise<number> {
  const ui = cliUi.create(args.runtime);
  ui.intro("moonrake plugin migrate");

  const pluginDir = args.dir
    ? resolve(args.runtime.cwd, args.dir)
    : resolve(args.runtime.cwd);
  const yes = Boolean(args.yes);
  const noRenames = Boolean(args.noRenames);
  const nonInteractive = Boolean(args.nonInteractive);
  const emptyType = args.empty?.trim();
  const customSlugRaw = args.name;

  const loadSpin = ui.spinner();
  loadSpin.start("Loading plugin schemas...");
  let loaded: Awaited<ReturnType<typeof pluginLoader.loadPlugin>>;
  try {
    loaded = await pluginLoader.loadPlugin({ pluginDir });
    loadSpin.stop(`Loaded plugin "${loaded.plugin.name}"`);
  } catch (err) {
    loadSpin.error("Failed to load plugin");
    throw err;
  }
  const { plugin } = loaded;

  if (plugin.componentTypes.length === 0) {
    ui.outro(`Plugin "${plugin.name}" defines no component types.`);
    return 0;
  }

  const journal: MigrationJournal = schemaSnapshot.readJournal({
    pluginDir,
  }) ?? {
    version: MIGRATIONS_JOURNAL_VERSION,
    entries: [],
  };

  // Handle --empty <type> [name] scaffold mode.
  if (emptyType !== undefined) {
    const ct = plugin.componentTypes.find((item) => item.id === emptyType);
    if (!ct) {
      const available = plugin.componentTypes.map((c) => c.id).join(", ");
      throw new CliError(
        `Unknown component type "${emptyType}" for --empty. Declared component types: ${available}.`,
      );
    }

    let latest = schemaSnapshot.getLatestJournalEntry(journal, ct.id);
    if (!latest) {
      const initialSnap = schemaSnapshot.writeVersionSnapshot({
        pluginDir,
        componentType: ct.id,
        schemaVersion: 1,
        schema: ct.settingsSchema,
      });
      latest = {
        componentType: ct.id,
        schemaVersion: 1,
        tag: schemaSnapshot.formatMigrationTag(1, "initial"),
        snapshot: initialSnap.relPath,
        when: Date.now(),
      };
      journal.entries.push(latest);
      ui.step(
        `Created initial snapshot for "${ct.id}" v1 at ${ui.pc.dim(initialSnap.filePath)}`,
      );
    }

    const fromVersion = latest.schemaVersion;
    const toVersion = fromVersion + 1;
    const slug = migrateDiff.sanitizeSlug(customSlugRaw ?? "custom");
    const tag = schemaSnapshot.formatMigrationTag(toVersion, slug);
    const scriptRel = schemaSnapshot.formatScriptRelPath(ct.id, tag);
    const scriptContent = migrateDiff.renderEmptyJqMigration({
      componentType: ct.id,
      from: fromVersion,
      to: toVersion,
    });
    const scriptPath = writeMigrationScript(
      pluginDir,
      scriptRel,
      scriptContent,
    );
    const snap = schemaSnapshot.writeVersionSnapshot({
      pluginDir,
      componentType: ct.id,
      schemaVersion: toVersion,
      schema: ct.settingsSchema,
    });

    journal.entries.push({
      componentType: ct.id,
      schemaVersion: toVersion,
      tag,
      script: scriptRel,
      snapshot: snap.relPath,
      when: Date.now(),
    });
    const journalPath = schemaSnapshot.writeJournal({ pluginDir, journal });

    ui.success(
      `Scaffolded empty migration for "${ct.id}" (v${fromVersion} -> v${toVersion}):\n  Script:   ${scriptPath}\n  Snapshot: ${snap.filePath}\n  Journal:  ${journalPath}`,
    );
    ui.outro("Migration scaffolded.");
    return 0;
  }

  let updatedCount = 0;

  for (const ct of plugin.componentTypes) {
    const currentHash = schemaSnapshot.hashJsonSchema(ct.settingsSchema);
    const latest = schemaSnapshot.getLatestJournalEntry(journal, ct.id);

    if (!latest) {
      const snap = schemaSnapshot.writeVersionSnapshot({
        pluginDir,
        componentType: ct.id,
        schemaVersion: 1,
        schema: ct.settingsSchema,
      });
      journal.entries.push({
        componentType: ct.id,
        schemaVersion: 1,
        tag: schemaSnapshot.formatMigrationTag(1, "initial"),
        snapshot: snap.relPath,
        when: Date.now(),
      });
      ui.step(
        `Created initial snapshot for "${ct.id}" v1 at ${ui.pc.dim(snap.filePath)}`,
      );
      updatedCount += 1;
      continue;
    }

    const snapshotRel =
      latest.snapshot ??
      schemaSnapshot.formatSnapshotRelPath(ct.id, latest.schemaVersion);
    const previous = schemaSnapshot.readSnapshot({
      pluginDir,
      componentType: ct.id,
      snapshotRelPath: snapshotRel,
    });

    if (!previous) {
      throw new CliError(
        `Journal entry "${latest.tag}" (v${latest.schemaVersion}) for "${ct.id}" references missing snapshot "${snapshotRel}".`,
      );
    }

    if (previous.hash === currentHash) {
      ui.info(
        `No schema changes for component type "${ct.id}" (v${latest.schemaVersion}).`,
      );
      continue;
    }

    const fromVersion = latest.schemaVersion;
    const toVersion = fromVersion + 1;

    const planned = await migrateDiff.planMigration({
      componentType: ct.id,
      fromVersion,
      toVersion,
      previousSchema: previous.schema,
      currentSchema: ct.settingsSchema,
      nonInteractive,
      yes,
      noRenames,
      prompt: args.runtime.prompt,
      ...(ui.interactive
        ? {
            confirm: (question: string) =>
              ui.confirm({ message: question, initialValue: true }),
          }
        : {}),
    });

    const slug = migrateDiff.sanitizeSlug(customSlugRaw ?? planned.slug);
    const tag = schemaSnapshot.formatMigrationTag(toVersion, slug);
    const scriptRel = schemaSnapshot.formatScriptRelPath(ct.id, tag);
    const scriptPath = writeMigrationScript(
      pluginDir,
      scriptRel,
      planned.jqCode,
    );
    const snap = schemaSnapshot.writeVersionSnapshot({
      pluginDir,
      componentType: ct.id,
      schemaVersion: toVersion,
      schema: ct.settingsSchema,
    });

    journal.entries.push({
      componentType: ct.id,
      schemaVersion: toVersion,
      tag,
      script: scriptRel,
      snapshot: snap.relPath,
      when: Date.now(),
    });

    const detailLines = [
      `Generated migration for "${ct.id}" (v${fromVersion} -> v${toVersion}):`,
      `  Script:   ${scriptPath}`,
      `  Snapshot: ${snap.filePath}`,
      ...planned.summary.map((item) => `  - ${item}`),
    ];
    ui.success(detailLines.join("\n"));
    for (const warning of planned.warnings) {
      ui.warn(warning);
    }

    updatedCount += 1;
  }

  if (updatedCount > 0) {
    const journalPath = schemaSnapshot.writeJournal({ pluginDir, journal });
    ui.outro(`Updated migration journal: ${ui.pc.dim(journalPath)}`);
  } else {
    ui.outro("All component type schemas are up to date.");
  }

  return 0;
}

export const migrateCommand = {
  run,
};
