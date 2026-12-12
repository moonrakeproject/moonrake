import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../cli.ts";
import { createCapturedRuntime, createTempConfigDir } from "../test_helpers.ts";

describe("init command", () => {
  it("scaffolds a complete plugin repository with scripts, charts, workflow, migrations registry, and initial snapshot", async () => {
    const temp = createTempConfigDir();
    try {
      const targetDir = join(temp.dir, "my-redis-plugin");
      const captured = createCapturedRuntime({
        configDir: temp.dir,
        cwd: temp.dir,
      });

      const code = await runCli({
        argv: ["init", "redis", "--dir", targetDir],
        runtime: captured.runtime,
      });

      assert.equal(code, 0, captured.getStderr());
      assert.match(captured.getStdout(), /Initialized Moonrake plugin "redis"/);

      const expectedFiles = [
        "package.json",
        "tsconfig.json",
        ".gitignore",
        "README.md",
        "src/plugin.ts",
        "src/server.ts",
        "src/migrations/index.ts",
        "src/panels/overview.tsx",
        "charts/redis/Chart.yaml",
        "charts/redis/values.yaml",
        "charts/redis/templates/deployment.yaml",
        "charts/redis/templates/service.yaml",
        "charts/backend/Chart.yaml",
        "charts/backend/values.yaml",
        "charts/backend/templates/deployment.yaml",
        "charts/backend/templates/service.yaml",
        ".moonrake/snapshots/redis.schema.json",
        ".github/workflows/release.yml",
      ];

      for (const rel of expectedFiles) {
        assert.equal(
          existsSync(join(targetDir, rel)),
          true,
          `expected scaffolded file ${rel}`,
        );
      }

      // Verify package.json scripts and dependencies
      const pkg = JSON.parse(
        readFileSync(join(targetDir, "package.json"), "utf8"),
      );
      assert.equal(pkg.scripts.dev, "moonrake dev");
      assert.equal(pkg.scripts.build, "moonrake build");
      assert.equal(pkg.scripts.migrate, "moonrake migrate");
      assert.equal(pkg.scripts.typecheck, "tsc --noEmit");
      assert.equal(pkg.scripts.test, "node --test src/**/*.test.ts");
      assert.ok(pkg.dependencies["@moonrake/plugin"]);
      assert.ok(pkg.dependencies["@moonrake/ui"]);
      assert.ok(pkg.dependencies["zod"]);
      assert.ok(pkg.dependencies["react"]);
      assert.ok(pkg.dependencies["react-dom"]);
      assert.ok(pkg.devDependencies["@moonrake/cli"]);

      // Verify server.ts wires migrations into createPluginServer
      const serverTs = readFileSync(join(targetDir, "src/server.ts"), "utf8");
      assert.match(
        serverTs,
        /createPluginServer\(\{\s*plugin,\s*migrations\s*\}\)/,
      );

      // Verify overview.tsx uses @moonrake/ui and @moonrake/plugin/react
      const overviewTsx = readFileSync(
        join(targetDir, "src/panels/overview.tsx"),
        "utf8",
      );
      assert.match(overviewTsx, /@moonrake\/ui/);
      assert.match(overviewTsx, /@moonrake\/plugin\/react/);
      assert.match(overviewTsx, /ActionButton/);
      assert.match(overviewTsx, /StatusBadge/);
      assert.match(overviewTsx, /Button/);
      assert.match(overviewTsx, /useComponent/);
      assert.match(overviewTsx, /useAction/);

      // Verify backend chart mounts moonrake-plugin-token Secret
      const backendDeploy = readFileSync(
        join(targetDir, "charts/backend/templates/deployment.yaml"),
        "utf8",
      );
      assert.match(backendDeploy, /moonrake-plugin-token/);
      assert.match(backendDeploy, /MOONRAKE_PLUGIN_TOKEN/);

      // Verify release workflow pushes OCI tag on v* tags
      const releaseYml = readFileSync(
        join(targetDir, ".github/workflows/release.yml"),
        "utf8",
      );
      assert.match(releaseYml, /npm ci/);
      assert.match(
        releaseYml,
        /npm run build -- --push ghcr\.io\/\$\{\{ github\.repository \}\}:\$\{\{ github\.ref_name \}\}/,
      );

      // Verify initial snapshot contains schemaVersion 1 and valid JSON Schema 2020-12
      const snapshot = JSON.parse(
        readFileSync(
          join(targetDir, ".moonrake/snapshots/redis.schema.json"),
          "utf8",
        ),
      );
      assert.equal(snapshot.schemaVersion, 1);
      assert.equal(
        snapshot.schema.$schema,
        "https://json-schema.org/draft/2020-12/schema",
      );
      assert.equal(snapshot.schema.type, "object");
      assert.ok(snapshot.schema.properties.image);
      assert.ok(snapshot.schema.properties.port);
      assert.ok(snapshot.schema.properties.replicas);
    } finally {
      temp.cleanup();
    }
  });

  it("rejects invalid DNS-1035 plugin names and non-empty directories", async () => {
    const temp = createTempConfigDir();
    try {
      // Invalid uppercase name
      const cap1 = createCapturedRuntime({
        configDir: temp.dir,
        cwd: temp.dir,
      });
      assert.equal(
        await runCli({ argv: ["init", "BadName"], runtime: cap1.runtime }),
        1,
      );
      assert.match(cap1.getStderr(), /DNS-1035/);

      // Exceeds 47 chars
      const longName = "a".repeat(48);
      const cap2 = createCapturedRuntime({
        configDir: temp.dir,
        cwd: temp.dir,
      });
      assert.equal(
        await runCli({ argv: ["init", longName], runtime: cap2.runtime }),
        1,
      );
      assert.match(cap2.getStderr(), /max 47 chars/);

      // Non-empty directory
      const existingDir = join(temp.dir, "occupied");
      const cap3 = createCapturedRuntime({
        configDir: temp.dir,
        cwd: temp.dir,
      });
      assert.equal(
        await runCli({
          argv: ["init", "cache", "--dir", existingDir],
          runtime: cap3.runtime,
        }),
        0,
      );
      writeFileSync(join(existingDir, "extra.txt"), "hi", "utf8");

      const cap4 = createCapturedRuntime({
        configDir: temp.dir,
        cwd: temp.dir,
      });
      assert.equal(
        await runCli({
          argv: ["init", "cache", "--dir", existingDir],
          runtime: cap4.runtime,
        }),
        1,
      );
      assert.match(cap4.getStderr(), /not empty/);
    } finally {
      temp.cleanup();
    }
  });
});
