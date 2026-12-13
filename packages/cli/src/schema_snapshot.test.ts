import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { describe, it } from "node:test";
import {
  isInsideMigrationsDir,
  MIGRATIONS_JOURNAL_VERSION,
  readJournal,
  readSnapshot,
  validateMigrationJournal,
  writeJournal,
  writeVersionSnapshot,
} from "./schema_snapshot.ts";
import { CliError, isRecord, type JsonObject } from "./types.ts";

const sampleSchema: JsonObject = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    port: { type: "integer", default: 6379 },
  },
};

function createDirSymlink(targetDir: string, linkPath: string): void {
  symlinkSync(
    targetDir,
    linkPath,
    process.platform === "win32" ? "junction" : "dir",
  );
}

function tryCreateFileSymlink(targetFile: string, linkPath: string): boolean {
  try {
    symlinkSync(targetFile, linkPath, "file");
    return true;
  } catch (err) {
    if (
      process.platform === "win32" &&
      isRecord(err) &&
      err["code"] === "EPERM"
    ) {
      return false;
    }
    throw err;
  }
}

describe("schemaSnapshot realpath confinement", () => {
  it("enforces Windows cross-drive, UNC, prefix-collision, and POSIX traversal checks in isInsideMigrationsDir", () => {
    assert.equal(
      isInsideMigrationsDir({
        rootDir: "D:\\plugin\\migrations",
        targetPath: "C:\\Windows\\win.ini",
        pathOps: win32,
      }),
      false,
    );
    assert.equal(
      isInsideMigrationsDir({
        rootDir: "D:\\plugin\\migrations",
        targetPath: "\\\\server\\share\\secret.json",
        pathOps: win32,
      }),
      false,
    );
    assert.equal(
      isInsideMigrationsDir({
        rootDir: "D:\\plugin\\migrations",
        targetPath: "D:\\plugin\\migrations-evil\\cache_v1.snapshot.json",
        pathOps: win32,
      }),
      false,
    );
    assert.equal(
      isInsideMigrationsDir({
        rootDir: "D:\\plugin\\migrations",
        targetPath: "D:\\plugin",
        pathOps: win32,
      }),
      false,
    );
    assert.equal(
      isInsideMigrationsDir({
        rootDir: "D:\\plugin\\migrations",
        targetPath: "D:\\plugin\\migrations\\meta\\cache_v1.snapshot.json",
        pathOps: win32,
      }),
      true,
    );
    assert.equal(
      isInsideMigrationsDir({
        rootDir: "D:\\plugin\\migrations",
        targetPath: "D:\\plugin\\migrations\\meta\\..cache_v1.snapshot.json",
        pathOps: win32,
      }),
      true,
    );

    assert.equal(
      isInsideMigrationsDir({
        rootDir: "/workspace/plugin/migrations",
        targetPath: "/workspace/plugin/secret.json",
        pathOps: posix,
      }),
      false,
    );
    assert.equal(
      isInsideMigrationsDir({
        rootDir: "/workspace/plugin/migrations",
        targetPath: "/workspace/plugin/migrations-evil/cache_v1.snapshot.json",
        pathOps: posix,
      }),
      false,
    );
    assert.equal(
      isInsideMigrationsDir({
        rootDir: "/workspace/plugin/migrations",
        targetPath: "/etc/passwd",
        pathOps: posix,
      }),
      false,
    );
    assert.equal(
      isInsideMigrationsDir({
        rootDir: "/workspace/plugin/migrations",
        targetPath: "/workspace/plugin/migrations/meta/cache_v1.snapshot.json",
        pathOps: posix,
      }),
      true,
    );
    assert.equal(
      isInsideMigrationsDir({
        rootDir: "/workspace/plugin/migrations",
        targetPath:
          "/workspace/plugin/migrations/meta/..cache_v1.snapshot.json",
        pathOps: posix,
      }),
      true,
    );
  });

  it("rejects snapshot symlink directories escaping migrations/ in readSnapshot and validateMigrationJournal", () => {
    const root = mkdtempSync(join(tmpdir(), "moonrake-snap-escape-"));
    try {
      const pluginDir = join(root, "plugin");
      const migrationsDir = join(pluginDir, "migrations");
      const metaDir = join(migrationsDir, "meta");
      const outsideDir = join(root, "outside");
      mkdirSync(metaDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const outsideSnapshot = join(outsideDir, "secret.snapshot.json");
      writeFileSync(outsideSnapshot, JSON.stringify(sampleSchema), "utf8");

      const escapedLinkDir = join(metaDir, "escaped");
      createDirSymlink(outsideDir, escapedLinkDir);

      const escapedRelPath = "meta/escaped/secret.snapshot.json";
      writeJournal({
        pluginDir,
        journal: {
          version: MIGRATIONS_JOURNAL_VERSION,
          entries: [
            {
              componentType: "cache",
              schemaVersion: 1,
              tag: "0001_initial",
              snapshot: escapedRelPath,
            },
          ],
        },
      });

      assert.throws(
        () =>
          readSnapshot({
            pluginDir,
            componentType: "cache",
            snapshotRelPath: escapedRelPath,
          }),
        (err: unknown) =>
          err instanceof CliError &&
          /resolves outside migrations directory/.test(err.message),
      );

      assert.throws(
        () =>
          readSnapshot({
            pluginDir,
            componentType: "cache",
          }),
        (err: unknown) =>
          err instanceof CliError &&
          /resolves outside migrations directory/.test(err.message),
      );

      assert.throws(
        () =>
          validateMigrationJournal({
            pluginDir,
            componentTypes: [{ id: "cache", settingsSchema: sampleSchema }],
          }),
        (err: unknown) =>
          err instanceof CliError &&
          /resolves outside migrations directory/.test(err.message),
      );

      assert.throws(
        () =>
          validateMigrationJournal({
            pluginDir,
            componentTypes: [{ id: "cache", settingsSchema: sampleSchema }],
            skipSnapshotCheck: true,
          }),
        (err: unknown) =>
          err instanceof CliError &&
          /resolves outside migrations directory/.test(err.message),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects direct file symlinks escaping migrations/ for both snapshot and script", () => {
    const root = mkdtempSync(join(tmpdir(), "moonrake-snap-filelink-"));
    try {
      const pluginDir = join(root, "plugin");
      const migrationsDir = join(pluginDir, "migrations");
      const metaDir = join(migrationsDir, "meta");
      const scriptDir = join(migrationsDir, "cache");
      const outsideDir = join(root, "outside");
      mkdirSync(metaDir, { recursive: true });
      mkdirSync(scriptDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const outsideSnapshot = join(outsideDir, "leaked.snapshot.json");
      writeFileSync(outsideSnapshot, JSON.stringify(sampleSchema), "utf8");
      const snapshotLink = join(metaDir, "cache_v1.snapshot.json");

      if (!tryCreateFileSymlink(outsideSnapshot, snapshotLink)) {
        return;
      }

      writeJournal({
        pluginDir,
        journal: {
          version: MIGRATIONS_JOURNAL_VERSION,
          entries: [
            {
              componentType: "cache",
              schemaVersion: 1,
              tag: "0001_initial",
              snapshot: "meta/cache_v1.snapshot.json",
            },
          ],
        },
      });

      assert.throws(
        () =>
          readSnapshot({
            pluginDir,
            componentType: "cache",
            snapshotRelPath: "meta/cache_v1.snapshot.json",
          }),
        /resolves outside migrations directory/,
      );

      assert.throws(
        () =>
          validateMigrationJournal({
            pluginDir,
            componentTypes: [{ id: "cache", settingsSchema: sampleSchema }],
            skipSnapshotCheck: true,
          }),
        /resolves outside migrations directory/,
      );

      // Also verify writeVersionSnapshot refuses overwriting an escaping file symlink.
      assert.throws(
        () =>
          writeVersionSnapshot({
            pluginDir,
            componentType: "cache",
            schemaVersion: 1,
            schema: {
              type: "object",
              properties: { overwritten: { type: "boolean" } },
            },
          }),
        /resolves outside migrations directory/,
      );
      assert.deepEqual(
        JSON.parse(readFileSync(outsideSnapshot, "utf8")),
        sampleSchema,
      );

      // Also verify script symlink escape uses the shared realpath confinement check.
      rmSync(snapshotLink);
      writeVersionSnapshot({
        pluginDir,
        componentType: "cache",
        schemaVersion: 1,
        schema: sampleSchema,
      });
      writeVersionSnapshot({
        pluginDir,
        componentType: "cache",
        schemaVersion: 2,
        schema: sampleSchema,
      });

      const outsideScript = join(outsideDir, "evil.jq");
      writeFileSync(outsideScript, ".\n", "utf8");
      const scriptLink = join(scriptDir, "0002_evil.jq");
      assert.equal(tryCreateFileSymlink(outsideScript, scriptLink), true);

      writeJournal({
        pluginDir,
        journal: {
          version: MIGRATIONS_JOURNAL_VERSION,
          entries: [
            {
              componentType: "cache",
              schemaVersion: 1,
              tag: "0001_initial",
              snapshot: "meta/cache_v1.snapshot.json",
            },
            {
              componentType: "cache",
              schemaVersion: 2,
              tag: "0002_evil",
              script: "cache/0002_evil.jq",
              snapshot: "meta/cache_v2.snapshot.json",
            },
          ],
        },
      });

      assert.throws(
        () =>
          validateMigrationJournal({
            pluginDir,
            componentTypes: [{ id: "cache", settingsSchema: sampleSchema }],
          }),
        /resolves outside migrations directory/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects historical snapshot symlink escapes and non-file snapshot paths in validateMigrationJournal", () => {
    const root = mkdtempSync(join(tmpdir(), "moonrake-snap-history-"));
    try {
      const pluginDir = join(root, "plugin");
      const migrationsDir = join(pluginDir, "migrations");
      const metaDir = join(migrationsDir, "meta");
      const scriptDir = join(migrationsDir, "cache");
      const outsideDir = join(root, "outside");
      mkdirSync(metaDir, { recursive: true });
      mkdirSync(scriptDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      writeFileSync(
        join(outsideDir, "v1.snapshot.json"),
        JSON.stringify(sampleSchema),
        "utf8",
      );
      createDirSymlink(outsideDir, join(metaDir, "legacy"));
      writeVersionSnapshot({
        pluginDir,
        componentType: "cache",
        schemaVersion: 2,
        schema: sampleSchema,
      });
      writeFileSync(join(scriptDir, "0002_noop.jq"), ".\n", "utf8");

      writeJournal({
        pluginDir,
        journal: {
          version: MIGRATIONS_JOURNAL_VERSION,
          entries: [
            {
              componentType: "cache",
              schemaVersion: 1,
              tag: "0001_initial",
              snapshot: "meta/legacy/v1.snapshot.json",
            },
            {
              componentType: "cache",
              schemaVersion: 2,
              tag: "0002_noop",
              script: "cache/0002_noop.jq",
              snapshot: "meta/cache_v2.snapshot.json",
            },
          ],
        },
      });

      // Even though v2 is valid and latest, v1's escaping snapshot must fail validation.
      assert.throws(
        () =>
          validateMigrationJournal({
            pluginDir,
            componentTypes: [{ id: "cache", settingsSchema: sampleSchema }],
          }),
        /resolves outside migrations directory/,
      );

      // Snapshot pointing to a directory inside migrations/ must also fail.
      const dirAsSnapshot = join(metaDir, "not-a-file");
      mkdirSync(dirAsSnapshot, { recursive: true });
      writeJournal({
        pluginDir,
        journal: {
          version: MIGRATIONS_JOURNAL_VERSION,
          entries: [
            {
              componentType: "cache",
              schemaVersion: 1,
              tag: "0001_initial",
              snapshot: "meta/not-a-file",
            },
          ],
        },
      });

      assert.throws(
        () =>
          validateMigrationJournal({
            pluginDir,
            componentTypes: [{ id: "cache", settingsSchema: sampleSchema }],
            skipSnapshotCheck: true,
          }),
        /is not a regular file/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects symlinked migrations/meta escaping migrations/ for journal and snapshot reads and writes", () => {
    const root = mkdtempSync(join(tmpdir(), "moonrake-meta-escape-"));
    try {
      const pluginDir = join(root, "plugin");
      const migrationsDir = join(pluginDir, "migrations");
      const outsideMeta = join(root, "outside-meta");
      mkdirSync(migrationsDir, { recursive: true });
      mkdirSync(outsideMeta, { recursive: true });

      writeFileSync(
        join(outsideMeta, "_journal.json"),
        JSON.stringify({
          version: MIGRATIONS_JOURNAL_VERSION,
          entries: [
            {
              componentType: "cache",
              schemaVersion: 1,
              tag: "0001_initial",
            },
          ],
        }),
        "utf8",
      );
      writeFileSync(
        join(outsideMeta, "cache_v1.snapshot.json"),
        JSON.stringify(sampleSchema),
        "utf8",
      );

      createDirSymlink(outsideMeta, join(migrationsDir, "meta"));

      assert.throws(
        () => readJournal({ pluginDir }),
        /resolves outside migrations directory/,
      );

      assert.throws(
        () =>
          validateMigrationJournal({
            pluginDir,
            componentTypes: [{ id: "cache", settingsSchema: sampleSchema }],
          }),
        /resolves outside migrations directory/,
      );

      assert.throws(
        () =>
          writeVersionSnapshot({
            pluginDir,
            componentType: "cache",
            schemaVersion: 2,
            schema: sampleSchema,
          }),
        /resolves outside migrations directory/,
      );
      assert.equal(
        existsSync(join(outsideMeta, "cache_v2.snapshot.json")),
        false,
      );

      assert.throws(
        () =>
          writeJournal({
            pluginDir,
            journal: { version: MIGRATIONS_JOURNAL_VERSION, entries: [] },
          }),
        /resolves outside migrations directory/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("allows symlinks that remain confined inside migrations/", () => {
    const root = mkdtempSync(join(tmpdir(), "moonrake-snap-confined-"));
    try {
      const pluginDir = join(root, "plugin");
      const migrationsDir = join(pluginDir, "migrations");
      const metaDir = join(migrationsDir, "meta");
      const realSnapshotsDir = join(migrationsDir, "snapshots");
      mkdirSync(metaDir, { recursive: true });
      mkdirSync(realSnapshotsDir, { recursive: true });

      writeFileSync(
        join(realSnapshotsDir, "cache_v1.snapshot.json"),
        JSON.stringify(sampleSchema),
        "utf8",
      );
      createDirSymlink(realSnapshotsDir, join(metaDir, "linked"));

      writeJournal({
        pluginDir,
        journal: {
          version: MIGRATIONS_JOURNAL_VERSION,
          entries: [
            {
              componentType: "cache",
              schemaVersion: 1,
              tag: "0001_initial",
              snapshot: "meta/linked/cache_v1.snapshot.json",
            },
          ],
        },
      });

      const snapshot = readSnapshot({
        pluginDir,
        componentType: "cache",
      });
      assert.ok(snapshot);
      assert.equal(snapshot.schemaVersion, 1);

      const validation = validateMigrationJournal({
        pluginDir,
        componentTypes: [{ id: "cache", settingsSchema: sampleSchema }],
      });
      assert.equal(validation.hasMigrationsDir, true);
      assert.equal(validation.schemaVersions["cache"], 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
