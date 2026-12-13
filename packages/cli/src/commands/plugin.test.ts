import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runCli } from "../cli.ts";
import { createCapturedRuntime, createTempConfigDir } from "../test_helpers.ts";

describe("CLI top-level & plugin dispatch", () => {
  it("shows only auth and plugin groups in root help", async () => {
    const temp = createTempConfigDir();
    try {
      const cap = createCapturedRuntime({ configDir: temp.dir });
      const code = await runCli({ argv: ["--help"], runtime: cap.runtime });
      assert.equal(code, 0, cap.getStderr());
      const out = cap.getStdout();
      assert.match(out, /\bauth\b/);
      assert.match(out, /\bplugin\b/);
      assert.doesNotMatch(out, /\bcomponent\b/);
      assert.doesNotMatch(out, /\baction\b/);
      assert.doesNotMatch(out, /\buse\b/);
      assert.doesNotMatch(out, /\bdev\b/);
    } finally {
      temp.cleanup();
    }
  });

  it("shows authoring subcommands in plugin help and rejects removed subcommands", async () => {
    const temp = createTempConfigDir();
    try {
      const helpCap = createCapturedRuntime({ configDir: temp.dir });
      const helpCode = await runCli({
        argv: ["plugin", "--help"],
        runtime: helpCap.runtime,
      });
      assert.equal(helpCode, 0, helpCap.getStderr());
      const out = helpCap.getStdout();
      assert.match(out, /\binit\b/);
      assert.match(out, /\bserve\b/);
      assert.match(out, /\bmigrate\b/);
      assert.match(out, /\bbuild\b/);
      assert.doesNotMatch(out, /\binstall\b/);
      assert.doesNotMatch(out, /\bremove\b/);
      assert.doesNotMatch(out, /\bdev\b/);

      const authHelp = createCapturedRuntime({ configDir: temp.dir });
      assert.equal(
        await runCli({ argv: ["auth", "--help"], runtime: authHelp.runtime }),
        0,
      );
      assert.match(authHelp.getStdout(), /\blogin\b/);
      assert.match(authHelp.getStdout(), /\blogout\b/);
      assert.match(authHelp.getStdout(), /\bwhoami\b/);

      const badPluginSub = createCapturedRuntime({ configDir: temp.dir });
      assert.equal(
        await runCli({
          argv: ["plugin", "install", "ghcr.io/acme/foo:v1.0.0"],
          runtime: badPluginSub.runtime,
        }),
        1,
      );
      assert.match(badPluginSub.getStderr(), /unknown command 'install'/i);

      const badTop = createCapturedRuntime({ configDir: temp.dir });
      assert.equal(
        await runCli({ argv: ["component", "list"], runtime: badTop.runtime }),
        1,
      );
      assert.match(badTop.getStderr(), /unknown command 'component'/i);

      const typo = createCapturedRuntime({ configDir: temp.dir });
      assert.equal(await runCli({ argv: ["plugn"], runtime: typo.runtime }), 1);
      assert.match(typo.getStderr(), /Did you mean plugin\?/i);
    } finally {
      temp.cleanup();
    }
  });
});
