import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { runCli } from "../cli.ts";
import { schemaSnapshot } from "../schema_snapshot.ts";
import { createCapturedRuntime, createTempConfigDir } from "../test_helpers.ts";
import { isRecord } from "../types.ts";

function writePluginFixture(
  pluginDir: string,
  schemaVersion: number,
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
      schemaVersion: ${schemaVersion},
      chart: "charts/cache",
      settings: {
        jsonSchema: ${JSON.stringify(settingsSchema, null, 2)},
      },
      outputs: [],
    },
  ],
  panels: [],
  actions: [],
  permissions: [],
};
export default plugin;
`,
    "utf8",
  );
}

describe("migrate command", () => {
  it("diffs schema, resolves ambiguous rename interactively, generates executable TS migration, updates index.ts, snapshot, and schemaVersion", async () => {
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

      writePluginFixture(pluginDir, 1, v2Schema);
      schemaSnapshot.writeSnapshot({
        pluginDir,
        componentType: "cache",
        schemaVersion: 1,
        schema: v1Schema,
      });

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
        argv: ["migrate", "--dir", pluginDir],
        runtime: captured.runtime,
      });

      assert.equal(code, 0, captured.getStderr());
      assert.equal(captured.prompts.length, 3);
      assert.match(
        captured.prompts[2] ?? "",
        /Was 'legacyHost' renamed to 'endpoint'\?/,
      );

      // Verify generated TS migration file
      const migrationPath = join(
        pluginDir,
        "src",
        "migrations",
        "cache",
        "v1_to_v2.ts",
      );
      assert.equal(existsSync(migrationPath), true);
      const migrationSrc = readFileSync(migrationPath, "utf8");
      assert.match(migrationSrc, /export const migration = \{/);
      assert.match(migrationSrc, /TODO: transform "tags" from string to array/);

      // Dynamically import and execute the generated TS migration!
      const loadedMod: unknown = await import(
        `${pathToFileURL(migrationPath).href}?t=${Date.now()}`
      );
      assert.ok(isRecord(loadedMod) && isRecord(loadedMod["migration"]));
      const migrationObj = loadedMod["migration"];
      assert.equal(migrationObj["from"], 1);
      assert.equal(migrationObj["to"], 2);
      assert.equal(typeof migrationObj["up"], "function");

      const upFn = migrationObj["up"];
      if (typeof upFn === "function") {
        const migrated = upFn({
          legacyHost: "redis.internal",
          deprecatedFlag: true,
          port: "6379",
        });
        assert.deepEqual(migrated, {
          endpoint: "redis.internal",
          maxMemory: "256Mi",
          port: 6379,
        });
      }

      // Verify src/migrations/index.ts was updated and exports migrations["cache"]
      const indexPath = join(pluginDir, "src", "migrations", "index.ts");
      assert.equal(existsSync(indexPath), true);
      const indexMod: unknown = await import(
        `${pathToFileURL(indexPath).href}?t=${Date.now()}`
      );
      assert.ok(isRecord(indexMod) && isRecord(indexMod["migrations"]));
      const cacheMigrations = indexMod["migrations"]["cache"];
      assert.ok(Array.isArray(cacheMigrations));
      assert.equal(cacheMigrations.length, 1);

      // Verify snapshot was updated to v2
      const updatedSnap = schemaSnapshot.readSnapshot({
        pluginDir,
        componentType: "cache",
      });
      assert.ok(updatedSnap);
      assert.equal(updatedSnap.schemaVersion, 2);
      assert.equal(updatedSnap.hash, schemaSnapshot.hashJsonSchema(v2Schema));

      // Verify schemaVersion was bumped in src/plugin.ts
      const updatedPluginSrc = readFileSync(
        join(pluginDir, "src", "plugin.ts"),
        "utf8",
      );
      assert.match(updatedPluginSrc, /schemaVersion:\s*2/);
    } finally {
      temp.cleanup();
    }
  });

  it("fails in --non-interactive mode on ambiguous changes, and succeeds on unambiguous default additions", async () => {
    const temp = createTempConfigDir();
    try {
      const pluginDir = join(temp.dir, "plugin-non-interactive");
      const v1Schema = {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          host: { type: "string", default: "localhost" },
        },
      };

      // Ambiguous change: removed host + added address
      writePluginFixture(pluginDir, 1, {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          address: { type: "string", default: "localhost" },
        },
      });
      schemaSnapshot.writeSnapshot({
        pluginDir,
        componentType: "cache",
        schemaVersion: 1,
        schema: v1Schema,
      });

      const capFail = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: ["migrate", "--dir", pluginDir, "--non-interactive"],
          runtime: capFail.runtime,
        }),
        1,
      );
      assert.match(capFail.getStderr(), /Ambiguous schema change/);

      // Unambiguous change: keep host, add ttl with default
      writePluginFixture(pluginDir, 1, {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          host: { type: "string", default: "localhost" },
          ttl: { type: "integer", default: 300 },
        },
      });

      const capOk = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: ["migrate", "--dir", pluginDir, "--non-interactive"],
          runtime: capOk.runtime,
        }),
        0,
        capOk.getStderr(),
      );
      assert.equal(capOk.prompts.length, 0);
      assert.equal(
        existsSync(
          join(pluginDir, "src", "migrations", "cache", "v1_to_v2.ts"),
        ),
        true,
      );
    } finally {
      temp.cleanup();
    }
  });
});
