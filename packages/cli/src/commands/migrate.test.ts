import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../cli.ts";
import { migrateDiff } from "../migrate_diff.ts";
import { schemaSnapshot } from "../schema_snapshot.ts";
import { createCapturedRuntime, createTempConfigDir } from "../test_helpers.ts";

function writePluginFixture(
  pluginDir: string,
  settingsSchema: Record<string, unknown>,
): void {
  mkdirSync(join(pluginDir, "src"), { recursive: true });
  writeFileSync(
    join(pluginDir, "package.json"),
    JSON.stringify(
      {
        name: "moonrake-plugin-cache",
        version: "0.1.0",
        type: "module",
        dependencies: {
          "@moonrake/plugin": "^0.1.0",
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    join(pluginDir, "src", "plugin.ts"),
    `export const plugin = {
  name: "cache",
  displayName: "Cache",
  version: "0.1.0",
  componentTypes: [
    {
      id: "cache",
      displayName: "Cache",
      workload: { kind: "stateful", image: "valkey/valkey:8-alpine" },
      settings: {
        jsonSchema: ${JSON.stringify(settingsSchema, null, 2)},
      },
      outputs: [],
    },
  ],
  panels: [],
  actions: [],
  capabilities: [],
};
export default plugin;
`,
    "utf8",
  );
}

describe("migrate command", () => {
  it("initializes Drizzle-style journal on v1, resolves renames interactively on v2, and emits safe gojq migration scripts", async () => {
    const temp = createTempConfigDir();
    try {
      const pluginDir = join(temp.dir, "plugin-cache");
      const v1Schema = {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          legacyHost: { type: "string", default: "localhost" },
          deprecatedFlag: { type: "boolean", default: false },
          port: { type: "string", default: "6379" },
          tags: { type: "string" },
        },
        required: ["legacyHost", "port"],
      };

      const v2Schema = {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          endpoint: { type: "string", default: "localhost" },
          maxMemory: { type: "string", default: "256Mi" },
          port: { type: "integer", default: 6379 },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["endpoint", "maxMemory", "port"],
      };

      // 1. Initial migrate creates migrations/meta/_journal.json + meta/cache_v1.snapshot.json (NO .jq script for v1!).
      writePluginFixture(pluginDir, v1Schema);
      const capInit = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const initCode = await runCli({
        argv: ["plugin", "migrate", "--dir", pluginDir],
        runtime: capInit.runtime,
      });
      assert.equal(initCode, 0, capInit.getStderr());

      const journalV1 = schemaSnapshot.readJournal({ pluginDir });
      assert.ok(journalV1);
      assert.equal(journalV1.version, "1");
      assert.equal(journalV1.entries.length, 1);
      assert.equal(journalV1.entries[0]?.componentType, "cache");
      assert.equal(journalV1.entries[0]?.schemaVersion, 1);
      assert.equal(journalV1.entries[0]?.tag, "0001_initial");
      assert.equal(journalV1.entries[0]?.script, undefined);
      assert.equal(
        journalV1.entries[0]?.snapshot,
        "meta/cache_v1.snapshot.json",
      );
      assert.equal(
        existsSync(
          join(pluginDir, "migrations", "meta", "cache_v1.snapshot.json"),
        ),
        true,
      );

      // 2. Re-running with no changes reports up to date.
      const capNoop = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: ["plugin", "migrate", "--dir", pluginDir],
          runtime: capNoop.runtime,
        }),
        0,
      );
      assert.match(capNoop.getStdout(), /No schema changes/);

      // 3. Update schema to v2 and run migrate interactively.
      writePluginFixture(pluginDir, v2Schema);

      // Removed sorted: ["deprecatedFlag", "legacyHost"]
      // Added sorted:   ["endpoint", "maxMemory"]
      // Questions asked:
      // 1. deprecatedFlag -> endpoint? "n"
      // 2. deprecatedFlag -> maxMemory? "n"
      // 3. legacyHost -> endpoint? "y" (matched! skips legacyHost -> maxMemory)
      const captured = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
        promptAnswers: ["n", "n", "y"],
      });

      const code = await runCli({
        argv: ["plugin", "migrate", "--dir", pluginDir],
        runtime: captured.runtime,
      });

      assert.equal(code, 0, captured.getStderr());
      assert.equal(captured.prompts.length, 3);
      assert.match(
        captured.prompts[2] ?? "",
        /Renamed "legacyHost" to "endpoint"\? \[Y\/n\]/,
      );

      // Verify journal updated with v2 entry matching Go migrate.Journal format.
      const journalV2 = schemaSnapshot.readJournal({ pluginDir });
      assert.ok(journalV2);
      assert.equal(journalV2.entries.length, 2);
      const entry2 = journalV2.entries[1];
      assert.ok(entry2);
      assert.equal(entry2.componentType, "cache");
      assert.equal(entry2.schemaVersion, 2);
      assert.match(entry2.tag, /^0002_/);
      assert.equal(entry2.snapshot, "meta/cache_v2.snapshot.json");
      assert.equal(entry2.script, `cache/${entry2.tag}.jq`);

      // Verify generated .jq migration script contents.
      const jqPath = join(
        pluginDir,
        "migrations",
        ...(entry2.script?.split("/") ?? []),
      );
      assert.equal(existsSync(jqPath), true);
      const jqSrc = readFileSync(jqPath, "utf8");
      assert.match(
        jqSrc,
        /if has\("legacyHost"\) then \.\["endpoint"\] = \.\["legacyHost"\] \| del\(\.\["legacyHost"\]\) else \. end/,
      );
      assert.match(jqSrc, /del\(\.\["deprecatedFlag"\]\)/);
      assert.match(
        jqSrc,
        /if \(has\("maxMemory"\) \| not\) or \.\["maxMemory"\] == null then \.\["maxMemory"\] = "256Mi" else \. end/,
      );
      assert.match(
        jqSrc,
        /if has\("port"\) and \.\["port"\] != null then \.\["port"\] \|= \(tonumber \| floor\) else \. end/,
      );
      assert.match(jqSrc, /# TODO: transform "tags" from string to array/);

      // Verify v2 snapshot matches v2Schema hash.
      const updatedSnap = schemaSnapshot.readSnapshot({
        pluginDir,
        componentType: "cache",
      });
      assert.ok(updatedSnap);
      assert.equal(updatedSnap.schemaVersion, 2);
      assert.equal(updatedSnap.hash, schemaSnapshot.hashJsonSchema(v2Schema));
    } finally {
      temp.cleanup();
    }
  });

  it("supports --non-interactive, --no-renames, --yes, and --empty <type> [name]", async () => {
    const temp = createTempConfigDir();
    try {
      const pluginDir = join(temp.dir, "plugin-flags");
      const v1Schema = {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          storageGb: { type: "integer", default: 10 },
        },
      };

      writePluginFixture(pluginDir, v1Schema);
      const capInit = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: ["plugin", "migrate", "--dir", pluginDir],
          runtime: capInit.runtime,
        }),
        0,
      );

      // Ambiguous change: removed storageGb + added storageSize
      writePluginFixture(pluginDir, {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          storageSize: { type: "integer", default: 10 },
        },
      });

      // 1. --non-interactive fails on ambiguous rename.
      const capFail = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: ["plugin", "migrate", "--dir", pluginDir, "--non-interactive"],
          runtime: capFail.runtime,
        }),
        1,
      );
      assert.match(capFail.getStderr(), /Ambiguous schema change/);

      // 2. --yes auto-confirms single rename pair without prompting.
      const capYes = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: ["plugin", "migrate", "--dir", pluginDir, "--yes"],
          runtime: capYes.runtime,
        }),
        0,
        capYes.getStderr(),
      );
      assert.equal(capYes.prompts.length, 0);
      const journalAfterYes = schemaSnapshot.readJournal({ pluginDir });
      const v2Entry = journalAfterYes?.entries[1];
      assert.ok(v2Entry?.script);
      const v2Script = readFileSync(
        join(pluginDir, "migrations", ...v2Entry.script.split("/")),
        "utf8",
      );
      assert.match(
        v2Script,
        /if has\("storageGb"\) then \.\["storageSize"\] = \.\["storageGb"\] \| del\(\.\["storageGb"\]\) else \. end/,
      );

      // 3. --no-renames treats removed + added as delete + setDefault without prompting.
      writePluginFixture(pluginDir, {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          diskBytes: { type: "integer", default: 1024 },
        },
      });
      const capNoRenames = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: ["plugin", "migrate", "--dir", pluginDir, "--no-renames"],
          runtime: capNoRenames.runtime,
        }),
        0,
        capNoRenames.getStderr(),
      );
      assert.equal(capNoRenames.prompts.length, 0);
      const journalAfterNoRenames = schemaSnapshot.readJournal({ pluginDir });
      const v3Entry = journalAfterNoRenames?.entries[2];
      assert.ok(v3Entry?.script);
      const v3Script = readFileSync(
        join(pluginDir, "migrations", ...v3Entry.script.split("/")),
        "utf8",
      );
      assert.match(v3Script, /del\(\.\["storageSize"\]\)/);
      assert.match(v3Script, /\.\["diskBytes"\] = 1024/);

      // 4. --empty <type> [name] scaffolds stub .jq file (".") and increments schemaVersion to v4.
      const capEmpty = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: [
            "plugin",
            "migrate",
            "--dir",
            pluginDir,
            "--empty",
            "cache",
            "normalize_limits",
          ],
          runtime: capEmpty.runtime,
        }),
        0,
        capEmpty.getStderr(),
      );
      const journalAfterEmpty = schemaSnapshot.readJournal({ pluginDir });
      const v4Entry = journalAfterEmpty?.entries[3];
      assert.ok(v4Entry);
      assert.equal(v4Entry.schemaVersion, 4);
      assert.equal(v4Entry.tag, "0004_normalize_limits");
      assert.equal(v4Entry.script, "cache/0004_normalize_limits.jq");
      assert.equal(v4Entry.snapshot, "meta/cache_v4.snapshot.json");
      const v4Script = readFileSync(
        join(pluginDir, "migrations", "cache", "0004_normalize_limits.jq"),
        "utf8",
      );
      assert.match(v4Script, /^\.$/m);
    } finally {
      temp.cleanup();
    }
  });

  it("coerces boolean -> number/integer safely without invalid tonumber and guards non-object inputs", async () => {
    const plan = await migrateDiff.planMigration({
      componentType: "cache",
      fromVersion: 1,
      toVersion: 2,
      previousSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          enabled: { type: "boolean", default: false },
          highAvailability: { type: "boolean", default: true },
        },
      },
      currentSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          enabled: { type: "integer", default: 0 },
          highAvailability: { type: "number", default: 1 },
        },
      },
      nonInteractive: true,
    });

    assert.equal(plan.jqCode.includes("tonumber"), false);
    assert.match(plan.jqCode, /if type == "object" then \(/);
    assert.match(
      plan.jqCode,
      /if has\("enabled"\) and \.\["enabled"\] != null then \.\["enabled"\] \|= \(if \. == true then 1 elif \. == false then 0 else \. end\) else \. end/,
    );
    assert.match(
      plan.jqCode,
      /if has\("highAvailability"\) and \.\["highAvailability"\] != null then \.\["highAvailability"\] \|= \(if \. == true then 1 elif \. == false then 0 else \. end\) else \. end/,
    );
  });
});
