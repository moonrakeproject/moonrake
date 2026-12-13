import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../cli.ts";
import { createCapturedRuntime, createTempConfigDir } from "../test_helpers.ts";

describe("init command", () => {
  it("scaffolds the new plugin layout with Dockerfile, Drizzle migrations, defineComponent/definePlugin, api client, lazy panels, and test file", async () => {
    const temp = createTempConfigDir();
    try {
      const targetDir = join(temp.dir, "my-redis-plugin");
      const captured = createCapturedRuntime({
        configDir: temp.dir,
        cwd: temp.dir,
      });

      const code = await runCli({
        argv: ["plugin", "init", "redis", "--dir", targetDir],
        runtime: captured.runtime,
      });

      assert.equal(code, 0, captured.getStderr());
      assert.match(captured.getStdout(), /Initialized Moonrake plugin "redis"/);

      const expectedFiles = [
        "package.json",
        "tsconfig.json",
        "Dockerfile",
        ".gitignore",
        "README.md",
        "src/components/redis/settings.ts",
        "src/components/redis/index.ts",
        "src/components/index.ts",
        "src/actions/index.ts",
        "src/plugin.ts",
        "src/api.ts",
        "src/panels.ts",
        "src/panels/overview.tsx",
        "src/plugin.test.ts",
        "migrations/meta/_journal.json",
        "migrations/meta/redis_v1.snapshot.json",
        ".github/workflows/release.yml",
      ];

      for (const rel of expectedFiles) {
        assert.equal(
          existsSync(join(targetDir, rel)),
          true,
          `expected scaffolded file ${rel}`,
        );
      }

      // Verify legacy boilerplate and Helm charts are NOT scaffolded.
      assert.equal(existsSync(join(targetDir, "charts")), false);
      assert.equal(existsSync(join(targetDir, "src/server.ts")), false);
      assert.equal(existsSync(join(targetDir, "charts/backend")), false);
      assert.equal(
        existsSync(join(targetDir, "src/migrations/index.ts")),
        false,
      );
      assert.equal(existsSync(join(targetDir, ".moonrake/snapshots")), false);

      // Verify package.json scripts and dependencies.
      const pkg = JSON.parse(
        readFileSync(join(targetDir, "package.json"), "utf8"),
      );
      assert.equal(pkg.scripts.dev, undefined);
      assert.equal(pkg.scripts.serve, "moonrake plugin serve");
      assert.equal(pkg.scripts.build, "moonrake plugin build");
      assert.equal(pkg.scripts.migrate, "moonrake plugin migrate");
      assert.equal(pkg.scripts.typecheck, "tsc --noEmit");
      assert.equal(pkg.scripts.test, "node --test src/**/*.test.ts");
      assert.ok(pkg.dependencies["@moonrake/plugin"]);
      assert.ok(pkg.dependencies["@moonrake/ui"]);
      assert.ok(pkg.dependencies["zod"]);
      assert.ok(pkg.dependencies["react"]);
      assert.ok(pkg.dependencies["react-dom"]);
      assert.ok(pkg.devDependencies["@moonrake/cli"]);

      // Verify tsconfig.json is TS 6.0 compatible.
      const tsconfig = JSON.parse(
        readFileSync(join(targetDir, "tsconfig.json"), "utf8"),
      );
      assert.equal(tsconfig.compilerOptions.module, "ESNext");
      assert.equal(tsconfig.compilerOptions.moduleResolution, "Bundler");
      assert.deepEqual(tsconfig.compilerOptions.types, ["node"]);
      assert.equal(tsconfig.compilerOptions.allowImportingTsExtensions, true);

      // Verify Dockerfile uses moonrake-serve from @moonrake/plugin without @moonrake/cli and numeric UID for runAsNonRoot.
      const dockerfile = readFileSync(join(targetDir, "Dockerfile"), "utf8");
      assert.match(dockerfile, /npm ci --omit=dev \|\| npm install --omit=dev/);
      assert.match(dockerfile, /USER 1000:1000/);
      assert.equal(dockerfile.includes("USER node"), false);
      assert.match(dockerfile, /"\.\/node_modules\/\.bin\/moonrake-serve"/);
      assert.equal(dockerfile.includes("npx"), false);

      // Verify src/components/<name>/settings.ts exports the Zod settings schema with plain .meta() annotations.
      const settingsTs = readFileSync(
        join(targetDir, "src/components/redis/settings.ts"),
        "utf8",
      );
      assert.match(settingsTs, /export const settings = z\.object\(/);
      assert.match(settingsTs, /\.meta\(/);
      assert.equal(settingsTs.includes("fieldMeta"), false);

      // Verify src/components/<name>/index.ts imports settings and uses defineComponent, declarative workload, and template outputs.
      const componentTs = readFileSync(
        join(targetDir, "src/components/redis/index.ts"),
        "utf8",
      );
      assert.match(
        componentTs,
        /import \{ settings \} from "\.\/settings\.ts";/,
      );
      assert.match(componentTs, /defineComponent/);
      assert.match(componentTs, /\bsettings,/);
      assert.equal(componentTs.includes("fieldMeta"), false);
      assert.equal(componentTs.includes("charts/"), false);
      assert.match(componentTs, /workload:\s*\{/);
      assert.match(componentTs, /kind:\s*"stateless"/);
      assert.match(componentTs, /HOST:/);
      assert.match(componentTs, /value:\s*"\{\{ \.service\.host \}\}"/);

      const pluginTs = readFileSync(join(targetDir, "src/plugin.ts"), "utf8");
      assert.match(
        pluginTs,
        /import \{ components \} from "\.\/components\/index\.ts";/,
      );
      assert.match(pluginTs, /import panels from "\.\/panels\.ts";/);
      assert.match(pluginTs, /export default definePlugin\(\{/);
      assert.equal(pluginTs.includes("export const plugin"), false);
      assert.match(pluginTs, /capabilities:\s*\[\]/);

      const readmeMd = readFileSync(join(targetDir, "README.md"), "utf8");
      assert.equal(readmeMd.includes("src/components/redis/settings.ts"), true);
      assert.equal(readmeMd.includes("charts/backend"), false);
      assert.equal(/helm/i.test(readmeMd), false);

      // Verify api.ts uses default type import and createClient<typeof plugin>().
      const apiTs = readFileSync(join(targetDir, "src/api.ts"), "utf8");
      assert.match(apiTs, /import type plugin from "\.\/plugin\.ts";/);
      assert.match(apiTs, /createClient<typeof plugin>\(\)/);

      // Verify panels.ts uses definePanels<typeof components, typeof actions> with lazy import.
      const panelsTs = readFileSync(join(targetDir, "src/panels.ts"), "utf8");
      assert.match(panelsTs, /definePanels<typeof components, typeof actions>/);
      assert.match(panelsTs, /import\("\.\/panels\/overview\.tsx"\)/);

      // Verify overview.tsx uses api.* hooks and @moonrake/ui.
      const overviewTsx = readFileSync(
        join(targetDir, "src/panels/overview.tsx"),
        "utf8",
      );
      assert.match(overviewTsx, /api\.useComponent\(\)/);
      assert.match(overviewTsx, /api\.status\.useQuery\(\)/);
      assert.match(overviewTsx, /@moonrake\/ui/);

      // Verify plugin.test.ts uses testPlugin from @moonrake/plugin/test.
      const testTs = readFileSync(
        join(targetDir, "src/plugin.test.ts"),
        "utf8",
      );
      assert.match(testTs, /@moonrake\/plugin\/test/);
      assert.match(testTs, /testPlugin/);

      // Verify Drizzle-style migration journal & initial v1 snapshot.
      const journal = JSON.parse(
        readFileSync(join(targetDir, "migrations/meta/_journal.json"), "utf8"),
      );
      assert.equal(journal.version, "1");
      assert.equal(journal.entries.length, 1);
      assert.equal(journal.entries[0].componentType, "redis");
      assert.equal(journal.entries[0].schemaVersion, 1);
      assert.equal(journal.entries[0].tag, "0001_initial");
      assert.equal(journal.entries[0].snapshot, "meta/redis_v1.snapshot.json");

      const snapshot = JSON.parse(
        readFileSync(
          join(targetDir, "migrations/meta/redis_v1.snapshot.json"),
          "utf8",
        ),
      );
      assert.equal(
        snapshot.$schema,
        "https://json-schema.org/draft/2020-12/schema",
      );
      assert.equal(snapshot.type, "object");
      assert.ok(snapshot.properties.image);
      assert.ok(snapshot.properties.port);
      assert.ok(snapshot.properties.replicas);

      // Verify scaffolded release workflow pins GitHub Actions to commit SHAs and disables credential persistence.
      const releaseWorkflow = readFileSync(
        join(targetDir, ".github/workflows/release.yml"),
        "utf8",
      );
      const usesLines = releaseWorkflow
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith("uses:"));
      assert.equal(usesLines.length, 2);
      for (const usesLine of usesLines) {
        assert.match(
          usesLine,
          /^uses:\s+[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}(?:\s+#.*)?$/,
          `expected SHA-pinned action in "${usesLine}"`,
        );
      }
      assert.match(
        releaseWorkflow,
        /- name: Checkout\r?\n\s+uses: actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1\r?\n\s+with:\r?\n\s+persist-credentials: false/,
      );
      assert.match(
        releaseWorkflow,
        /- name: Setup Node\.js\r?\n\s+uses: actions\/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7\.2\.0/,
      );
    } finally {
      temp.cleanup();
    }
  });

  it("rejects invalid DNS-1035 plugin names and non-empty directories", async () => {
    const temp = createTempConfigDir();
    try {
      const cap1 = createCapturedRuntime({
        configDir: temp.dir,
        cwd: temp.dir,
      });
      assert.equal(
        await runCli({
          argv: ["plugin", "init", "BadName"],
          runtime: cap1.runtime,
        }),
        1,
      );
      assert.match(cap1.getStderr(), /DNS-1035/);

      const longName = "a".repeat(48);
      const cap2 = createCapturedRuntime({
        configDir: temp.dir,
        cwd: temp.dir,
      });
      assert.equal(
        await runCli({
          argv: ["plugin", "init", longName],
          runtime: cap2.runtime,
        }),
        1,
      );
      assert.match(cap2.getStderr(), /max 47 chars/);

      const existingDir = join(temp.dir, "occupied");
      const cap3 = createCapturedRuntime({
        configDir: temp.dir,
        cwd: temp.dir,
      });
      assert.equal(
        await runCli({
          argv: ["plugin", "init", "cache", "--dir", existingDir],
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
          argv: ["plugin", "init", "cache", "--dir", existingDir],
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
