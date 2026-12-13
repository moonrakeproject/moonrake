import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { describe, it } from "node:test";

import { type PluginSseEvent, plugins } from "./plugins.ts";

function writeJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function streamFromChunks(
  chunks: readonly string[],
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      const next = chunks[index];
      index += 1;
      if (next !== undefined) {
        controller.enqueue(encoder.encode(next));
      }
    },
  });
}

describe("plugins.resolvePluginRef", () => {
  it("resolves plugin refs from E2E_PLUGIN_REGISTRY and supports overrides", () => {
    assert.equal(plugins.hasPluginRegistry({ env: {} }), false);
    assert.equal(plugins.resolvePluginRef({ name: "postgres", env: {} }), null);

    const baseEnv = { E2E_PLUGIN_REGISTRY: "ghcr.io/moonrake/" };
    assert.equal(plugins.hasPluginRegistry({ env: baseEnv }), true);
    assert.equal(
      plugins.resolvePluginRef({ name: "postgres", env: baseEnv }),
      "ghcr.io/moonrake/plugin-postgres:v0.1.0",
    );
    assert.equal(
      plugins.resolvePluginRef({ name: "nats", tag: "v0.2.0", env: baseEnv }),
      "ghcr.io/moonrake/plugin-nats:v0.2.0",
    );

    const overrideEnv = {
      E2E_PLUGIN_REGISTRY: "ghcr.io/moonrake",
      E2E_PLUGIN_POSTGRES_REF: "localhost:5000/custom-pg:v9.9.9",
      E2E_PLUGIN_POSTGRES_UPGRADE_REF: "localhost:5000/custom-pg:v10.0.0",
    };
    assert.equal(
      plugins.resolvePluginRef({ name: "postgres", env: overrideEnv }),
      "localhost:5000/custom-pg:v9.9.9",
    );
    assert.equal(
      plugins.resolvePluginRef({
        name: "postgres",
        overrideEnvVar: "E2E_PLUGIN_POSTGRES_UPGRADE_REF",
        env: overrideEnv,
      }),
      "localhost:5000/custom-pg:v10.0.0",
    );

    const fixtures = plugins.resolveFixtureRefs({
      env: {
        E2E_PLUGIN_REGISTRY: "registry.moonrake-e2e.svc.cluster.local:5000/",
      },
    });
    assert.deepEqual(fixtures, {
      echoV1: "registry.moonrake-e2e.svc.cluster.local:5000/plugin-echo:1.0.0",
      echoV2: "registry.moonrake-e2e.svc.cluster.local:5000/plugin-echo:2.0.0",
      echoV2ExpandedPerms:
        "registry.moonrake-e2e.svc.cluster.local:5000/plugin-echo:2.1.0",
      broken:
        "registry.moonrake-e2e.svc.cluster.local:5000/plugin-broken:1.0.0",
    });
  });
});

describe("plugins SSE parser", () => {
  it("parses JSON envelopes, comments, binary chunks, multi-line data, and errors", () => {
    const raw = [
      ": keepalive comment",
      "",
      "id: evt-1",
      "event: message",
      'data: {"data":{"subject":"orders.created","payload":"ok"}}',
      "",
      "event: chunk",
      'data: {"binaryBase64":"aGVsbG8="}',
      "",
      "event: note",
      "data: line one",
      "data: line two",
      "",
      "event: error",
      'data: {"error":{"code":"PLUGIN_UNAVAILABLE","plugin":"postgres","message":"backend down"}}',
      "",
    ].join("\r\n");

    const events = plugins.parseSseText(raw);
    assert.equal(events.length, 4);

    assert.equal(events[0]?.id, "evt-1");
    assert.equal(events[0]?.event, "message");
    assert.deepEqual(events[0]?.data, {
      subject: "orders.created",
      payload: "ok",
    });

    assert.equal(events[1]?.event, "chunk");
    assert.equal(events[1]?.binaryBase64, "aGVsbG8=");

    assert.equal(events[2]?.event, "note");
    assert.equal(events[2]?.data, "line one\nline two");

    assert.equal(events[3]?.event, "error");
    assert.deepEqual(events[3]?.error, {
      code: "PLUGIN_UNAVAILABLE",
      plugin: "postgres",
      message: "backend down",
    });
  });

  it("handles chunk boundaries and abort signals in parseSseStream", async () => {
    const stream = streamFromChunks([
      "event: mes",
      'sage\r\ndata: {"data":{"seq":1}}\r\n\r',
      "\nevent: message\ndata: ",
      '{"data":{"seq":2}}\n\nevent: message\ndata: {"data":{"seq":3}}\n\n',
    ]);

    const controller = new AbortController();
    const collected: PluginSseEvent[] = [];
    for await (const ev of plugins.parseSseStream({
      stream,
      signal: controller.signal,
    })) {
      collected.push(ev);
      if (collected.length === 2) {
        controller.abort();
      }
    }

    assert.equal(collected.length, 2);
    assert.deepEqual(collected[0]?.data, { seq: 1 });
    assert.deepEqual(collected[1]?.data, { seq: 2 });
  });
});

describe("plugins CLI runner & isolated workspace", () => {
  it("runs @moonrake/cli against a mock API server using an isolated MOONRAKE_CONFIG_DIR", async () => {
    const seenRequests: Array<{ method: string; url: string; auth?: string }> =
      [];

    const server = createServer(async (req, res) => {
      const method = req.method ?? "GET";
      const url = req.url ?? "/";
      seenRequests.push({
        method,
        url,
        auth: req.headers.authorization,
      });

      if (req.headers.authorization !== "Bearer e2e-test-token") {
        writeJson(res, 401, {
          error: { code: "UNAUTHORIZED", message: "bad token" },
        });
        return;
      }

      if (method === "GET" && url === "/api/auth/me") {
        writeJson(res, 200, {
          user: "admin@example.com",
          name: "Admin",
          method: "oidc",
          groups: ["admins"],
        });
        return;
      }

      writeJson(res, 404, { error: { code: "NOT_FOUND", message: url } });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP server address");
    }
    const port = address.port;
    const serverUrl = `http://127.0.0.1:${port}`;

    const workspace = plugins.createCliWorkspace({
      serverUrl,
      auth: { accessToken: "e2e-test-token", user: "admin" },
    });

    try {
      assert.equal(existsSync(workspace.configPath), true);

      // 1. Verify authenticated `moonrake auth whoami --json` carries the isolated Bearer token.
      const whoamiRes = await plugins.runCli({
        workspace,
        args: ["auth", "whoami", "--json"],
      });
      assert.equal(whoamiRes.exitCode, 0, whoamiRes.stderr);
      assert.match(whoamiRes.stdout, /admin@example\.com/);

      // 2. Verify `moonrake plugin --help` lists authoring subcommands.
      const helpRes = await plugins.runCli({
        workspace,
        args: ["plugin", "--help"],
      });
      assert.equal(helpRes.exitCode, 0, helpRes.stderr);
      assert.match(helpRes.stdout, /\binit\b/);
      assert.match(helpRes.stdout, /\bbuild\b/);

      // 3. Logout clears credentials and subsequent whoami fails.
      const logoutRes = await plugins.runCli({
        workspace,
        args: ["auth", "logout"],
      });
      assert.equal(logoutRes.exitCode, 0, logoutRes.stderr);

      const afterLogout = await plugins.runCli({
        workspace,
        args: ["auth", "whoami"],
      });
      assert.notEqual(afterLogout.exitCode, 0);

      assert.equal(seenRequests.length, 1);
      assert.equal(seenRequests[0]?.auth, "Bearer e2e-test-token");
    } finally {
      workspace.cleanup();
      assert.equal(existsSync(workspace.rootDir), false);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
