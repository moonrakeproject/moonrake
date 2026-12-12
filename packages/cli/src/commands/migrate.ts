import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseCommandArgs } from "../args.ts";
import { migrateDiff } from "../migrate_diff.ts";
import { pluginLoader } from "../plugin_loader.ts";
import {
  MIGRATIONS_JOURNAL_VERSION,
  type MigrationJournal,
  schemaSnapshot,
} from "../schema_snapshot.ts";
import { CliError, type CliRuntime } from "../types.ts";

export interface MigrateCommandArgs {
  argv: readonly string[];
  runtime: CliRuntime;
}

function printHelp(runtime: CliRuntime): void {
  runtime.stdout.write(
    [
      "Usage: moonrake migrate [options]",
      "",
      "Diff plugin settings schemas against Drizzle-style snapshots and generate gojq (.jq) migrations.",
      "",
      "Options:",
      "  --dir <path>            Plugin repository directory (defaults to cwd)",
      "  --yes, -y               Auto-confirm single rename pairs without prompting",
      "  --no-renames            Treat removed + added properties as delete + add without prompting",
      "  --non-interactive       Fail instead of prompting on ambiguous schema changes",
      "  --empty <type> [name]   Scaffold a custom empty .jq migration for <type> and bump schemaVersion",
      "  --name <slug>           Custom slug for the generated migration tag",
      "  -h, --help              Show help",
      "",
    ].join("\n"),
  );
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
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      dir: { kind: "string", short: "d" },
      yes: { kind: "boolean", short: "y" },
      "no-renames": { kind: "boolean" },
      "non-interactive": { kind: "boolean" },
      empty: { kind: "string" },
      name: { kind: "string" },
      help: { kind: "boolean", short: "h" },
    },
  });

  if (parsed.booleans["help"]) {
    printHelp(args.runtime);
    return 0;
  }

  const pluginDir = parsed.strings["dir"]
    ? resolve(args.runtime.cwd, parsed.strings["dir"])
    : resolve(args.runtime.cwd);
  const yes = Boolean(parsed.booleans["yes"]);
  const noRenames = Boolean(parsed.booleans["no-renames"]);
  const nonInteractive = Boolean(parsed.booleans["non-interactive"]);
  const emptyType = parsed.strings["empty"]?.trim();
  const customSlugRaw = parsed.strings["name"] ?? parsed.positionals[0];

  const loaded = await pluginLoader.loadPlugin({ pluginDir });
  const { plugin } = loaded;

  if (plugin.componentTypes.length === 0) {
    args.runtime.stdout.write(
      `Plugin "${plugin.name}" defines no component types.\n`,
    );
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
      args.runtime.stdout.write(
        `Created initial snapshot for "${ct.id}" v1 at ${initialSnap.filePath}\n`,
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

    args.runtime.stdout.write(
      `Scaffolded empty migration for "${ct.id}" (v${fromVersion} -> v${toVersion}):\n`,
    );
    args.runtime.stdout.write(`  Script:   ${scriptPath}\n`);
    args.runtime.stdout.write(`  Snapshot: ${snap.filePath}\n`);
    args.runtime.stdout.write(`  Journal:  ${journalPath}\n`);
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
      args.runtime.stdout.write(
        `Created initial snapshot for "${ct.id}" v1 at ${snap.filePath}\n`,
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
      args.runtime.stdout.write(
        `No schema changes for component type "${ct.id}" (v${latest.schemaVersion}).\n`,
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

    args.runtime.stdout.write(
      `Generated migration for "${ct.id}" (v${fromVersion} -> v${toVersion}):\n`,
    );
    args.runtime.stdout.write(`  Script:   ${scriptPath}\n`);
    args.runtime.stdout.write(`  Snapshot: ${snap.filePath}\n`);
    for (const item of planned.summary) {
      args.runtime.stdout.write(`  - ${item}\n`);
    }
    for (const warning of planned.warnings) {
      args.runtime.stderr.write(`Warning: ${warning}\n`);
    }

    updatedCount += 1;
  }

  if (updatedCount > 0) {
    const journalPath = schemaSnapshot.writeJournal({ pluginDir, journal });
    args.runtime.stdout.write(`Updated migration journal: ${journalPath}\n`);
  } else {
    args.runtime.stdout.write("All component type schemas are up to date.\n");
  }

  return 0;
}

export const migrateCommand = {
  run,
};
