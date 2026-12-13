import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runCli } from "../cli.ts";
import { createCapturedRuntime, createTempConfigDir } from "../test_helpers.ts";
import { isRecord } from "../types.ts";
import { serveCommand } from "./serve.ts";

const thisFile = fileURLToPath(import.meta.url);
const workspacePluginDistUrl = pathToFileURL(
  resolve(dirname(thisFile), "..", "..", "..", "plugin", "dist", "index.js"),
).href;

function writeSdkPluginFixture(pluginDir: string): void {
  mkdirSync(join(pluginDir, "src"), { recursive: true });
  writeFileSync(
    join(pluginDir, "package.json"),
    JSON.stringify(
      {
        name: "moonrake-plugin-ping",
        version: "0.3.0",
        type: "module",
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    join(pluginDir, "src", "plugin.ts"),
    `import { defineComponent, definePlugin } from ${JSON.stringify(workspacePluginDistUrl)};

const pingComp = defineComponent({
  displayName: "Ping",
  workload: { kind: "stateless", image: "nginx:alpine" },
  settings: {
    type: "object",
    properties: {
      greeting: { type: "string", default: "hello" },
    },
  },
});

export const plugin = definePlugin({
  name: "ping",
  displayName: "Ping",
  version: "0.3.0",
  components: {
    ping: pingComp,
  },
  actions: {
    echo: pingComp.query.handler(async ({ ctx }) => ({
      ok: true,
      component: ctx.component,
      greeting: ctx.settings["greeting"] ?? "hello",
    })),
  },
});

export default plugin;
`,
    "utf8",
  );
}

describe("serve command", () => {
  it("starts ConnectRPC plugin server directly from src/plugin.ts, serves /healthz, enforces token auth, and shuts down cleanly", async () => {
    const temp = createTempConfigDir();
    try {
      const pluginDir = join(temp.dir, "plugin-ping");
      writeSdkPluginFixture(pluginDir);

      const running = await serveCommand.startPluginBackendServer({
        pluginDir,
        port: 0,
        host: "127.0.0.1",
        token: "serve-secret-token",
      });

      try {
        assert.equal(running.pluginName, "ping");
        assert.equal(running.pluginVersion, "0.3.0");
        assert.ok(running.port > 0);

        // 1. /healthz probe returns 200 OK JSON.
        const healthzRes = await fetch(`${running.url}/healthz`);
        assert.equal(healthzRes.status, 200);
        const healthzJson = await healthzRes.json();
        assert.deepEqual(healthzJson, {
          status: "ok",
          plugin: "ping",
          version: "0.3.0",
        });

        // 2. ConnectRPC Health endpoint works.
        const rpcHealthRes = await fetch(
          `${running.url}/moonrake.plugin.v1.PluginService/Health`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Connect-Protocol-Version": "1",
            },
            body: "{}",
          },
        );
        assert.equal(rpcHealthRes.status, 200);
        const rpcHealth: unknown = await rpcHealthRes.json();
        assert.ok(isRecord(rpcHealth));
        assert.equal(rpcHealth["status"], "ok");
        assert.equal(rpcHealth["pluginVersion"], "0.3.0");

        // 3. ConnectRPC InvokeAction rejects missing token.
        const unauthRes = await fetch(
          `${running.url}/moonrake.plugin.v1.PluginService/InvokeAction`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Connect-Protocol-Version": "1",
            },
            body: JSON.stringify({
              action: "echo",
              context: { component: "db-1" },
              payloadJson: "{}",
            }),
          },
        );
        assert.equal(unauthRes.status, 401);

        // 4. ConnectRPC InvokeAction succeeds with valid X-Moonrake-Plugin-Token.
        const okRes = await fetch(
          `${running.url}/moonrake.plugin.v1.PluginService/InvokeAction`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Connect-Protocol-Version": "1",
              "X-Moonrake-Plugin-Token": "serve-secret-token",
            },
            body: JSON.stringify({
              action: "echo",
              context: {
                component: "db-1",
                settings: { greeting: "hi" },
              },
              payloadJson: "{}",
            }),
          },
        );
        assert.equal(okRes.status, 200);
        const okBody: unknown = await okRes.json();
        assert.ok(isRecord(okBody) && typeof okBody["resultJson"] === "string");
        assert.deepEqual(JSON.parse(okBody["resultJson"]), {
          ok: true,
          component: "db-1",
          greeting: "hi",
        });
      } finally {
        await running.close();
      }

      // 5. CLI command prints ready URL and exits cleanly on AbortSignal.
      const controller = new AbortController();
      const captured = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
        signal: controller.signal,
      });

      const runPromise = runCli({
        argv: [
          "plugin",
          "serve",
          "--dir",
          pluginDir,
          "--port",
          "0",
          "--host",
          "127.0.0.1",
        ],
        runtime: captured.runtime,
      });

      // Wait briefly until stdout logs the listening URL, then trigger graceful shutdown.
      const deadline = Date.now() + 5000;
      while (!captured.getStdout().includes("listening on http://")) {
        if (Date.now() > deadline) {
          throw new Error(
            `Timed out waiting for serve ready message. stderr: ${captured.getStderr()}`,
          );
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      controller.abort();

      const exitCode = await runPromise;
      assert.equal(exitCode, 0, captured.getStderr());
      assert.match(
        captured.getStdout(),
        /Plugin "ping" v0\.3\.0 listening on http:\/\/127\.0\.0\.1:\d+/,
      );

      // 6. Invalid port with trailing letters is rejected strictly.
      const capBadPort = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: ["plugin", "serve", "--dir", pluginDir, "--port", "8080abc"],
          runtime: capBadPort.runtime,
        }),
        1,
      );
      assert.match(capBadPort.getStderr(), /Invalid port "8080abc"/);
    } finally {
      temp.cleanup();
    }
  });
});
