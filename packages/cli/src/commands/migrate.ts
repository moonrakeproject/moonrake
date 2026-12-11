import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseCommandArgs } from "../args.ts";
import { migrateDiff } from "../migrate_diff.ts";
import { pluginLoader } from "../plugin_loader.ts";
import { schemaSnapshot } from "../schema_snapshot.ts";
import type { CliRuntime } from "../types.ts";

export interface MigrateCommandArgs {
  argv: readonly string[];
  runtime: CliRuntime;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tryBumpSchemaVersionInEntry(args: {
  entryPath: string;
  serviceTypeId: string;
  fromVersion: number;
  toVersion: number;
}): boolean {
  if (!existsSync(args.entryPath)) {
    return false;
  }
  const source = readFileSync(args.entryPath, "utf8");

  // Look for the service type id followed within a reasonable window by schemaVersion: <fromVersion>.
  const idPattern = new RegExp(
    `(id\\s*:\\s*["']${escapeRegExp(args.serviceTypeId)}["'][\\s\\S]{0,400}?schemaVersion\\s*:\\s*)${args.fromVersion}\\b`,
  );
  if (idPattern.test(source)) {
    const updated = source.replace(idPattern, `$1${args.toVersion}`);
    writeFileSync(args.entryPath, updated, "utf8");
    return true;
  }

  // Fallback: if there is a single schemaVersion: <fromVersion> occurrence in the file, update it.
  const singlePattern = new RegExp(
    `(schemaVersion\\s*:\\s*)${args.fromVersion}\\b`,
    "g",
  );
  const matches = source.match(singlePattern);
  if (matches && matches.length === 1) {
    const updated = source.replace(
      new RegExp(`(schemaVersion\\s*:\\s*)${args.fromVersion}\\b`),
      `$1${args.toVersion}`,
    );
    writeFileSync(args.entryPath, updated, "utf8");
    return true;
  }

  return false;
}

function printHelp(runtime: CliRuntime): void {
  runtime.stdout.write(
    [
      "Usage: moonrake migrate [options]",
      "",
      "Diff plugin settings schemas against committed snapshots and generate TypeScript migrations.",
      "",
      "Options:",
      "  --dir <path>         Plugin repository directory (defaults to cwd)",
      "  --non-interactive    Fail instead of prompting on ambiguous schema changes",
      "  -h, --help           Show help",
      "",
    ].join("\n"),
  );
}

async function run(args: MigrateCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      dir: { kind: "string", short: "d" },
      "non-interactive": { kind: "boolean" },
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
  const nonInteractive = Boolean(parsed.booleans["non-interactive"]);

  const loaded = await pluginLoader.loadPlugin({ pluginDir });
  const { plugin } = loaded;

  if (plugin.serviceTypes.length === 0) {
    args.runtime.stdout.write(
      `Plugin "${plugin.name}" defines no service types.\n`,
    );
    return 0;
  }

  let generatedCount = 0;

  for (const st of plugin.serviceTypes) {
    const currentHash = schemaSnapshot.hashJsonSchema(st.settingsSchema);
    const previous = schemaSnapshot.readSnapshot({
      pluginDir,
      serviceType: st.id,
    });

    if (!previous) {
      const snapshotPath = schemaSnapshot.writeSnapshot({
        pluginDir,
        serviceType: st.id,
        schemaVersion: st.schemaVersion,
        schema: st.settingsSchema,
      });
      args.runtime.stdout.write(
        `Created initial snapshot for "${st.id}" v${st.schemaVersion} at ${snapshotPath}\n`,
      );
      generatedCount += 1;
      continue;
    }

    if (previous.hash === currentHash) {
      args.runtime.stdout.write(
        `No schema changes for service type "${st.id}" (v${previous.schemaVersion}).\n`,
      );
      continue;
    }

    const fromVersion = previous.schemaVersion;
    const toVersion = fromVersion + 1;

    const planned = await migrateDiff.planMigration({
      serviceType: st.id,
      fromVersion,
      toVersion,
      previousSchema: previous.schema,
      currentSchema: st.settingsSchema,
      nonInteractive,
      prompt: args.runtime.prompt,
    });

    const migrationPath = join(
      schemaSnapshot.resolveMigrationsRoot(pluginDir),
      st.id,
      `v${fromVersion}_to_v${toVersion}.ts`,
    );
    mkdirSync(dirname(migrationPath), { recursive: true });
    writeFileSync(migrationPath, planned.code, "utf8");

    const snapshotPath = schemaSnapshot.writeSnapshot({
      pluginDir,
      serviceType: st.id,
      schemaVersion: toVersion,
      schema: st.settingsSchema,
    });

    let bumpedInSource = false;
    if (st.schemaVersion < toVersion) {
      bumpedInSource = tryBumpSchemaVersionInEntry({
        entryPath: loaded.entryPath,
        serviceTypeId: st.id,
        fromVersion: st.schemaVersion,
        toVersion,
      });
    }

    args.runtime.stdout.write(
      `Generated migration for "${st.id}" (v${fromVersion} -> v${toVersion}):\n`,
    );
    args.runtime.stdout.write(`  Migration: ${migrationPath}\n`);
    args.runtime.stdout.write(`  Snapshot:  ${snapshotPath}\n`);
    for (const item of planned.summary) {
      args.runtime.stdout.write(`  - ${item}\n`);
    }
    for (const warning of planned.warnings) {
      args.runtime.stderr.write(`Warning: ${warning}\n`);
    }
    if (st.schemaVersion < toVersion) {
      if (bumpedInSource) {
        args.runtime.stdout.write(
          `  Updated schemaVersion to ${toVersion} in ${loaded.entryPath}\n`,
        );
      } else {
        args.runtime.stdout.write(
          `Reminder: bump schemaVersion to ${toVersion} for service type "${st.id}" in ${loaded.entryPath}\n`,
        );
      }
    }

    generatedCount += 1;
  }

  if (generatedCount > 0) {
    const allSteps = schemaSnapshot.listAllMigrationSteps(pluginDir);
    const indexPath = join(
      schemaSnapshot.resolveMigrationsRoot(pluginDir),
      "index.ts",
    );
    mkdirSync(dirname(indexPath), { recursive: true });
    writeFileSync(
      indexPath,
      migrateDiff.renderMigrationsIndex({ stepsByServiceType: allSteps }),
      "utf8",
    );
    args.runtime.stdout.write(`Updated migrations registry: ${indexPath}\n`);
  } else {
    args.runtime.stdout.write("All service type schemas are up to date.\n");
  }

  return 0;
}

export const migrateCommand = {
  run,
};
