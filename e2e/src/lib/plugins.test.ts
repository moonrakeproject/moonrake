import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { describe, it } from "node:test";

import { type PluginSseEvent, plugins } from "./plugins.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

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
    let installedPostgres = false;
    let forceDeleted = false;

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

      if (method === "GET" && url === "/api/plugins") {
        const list = installedPostgres
          ? [
              {
                name: "postgres",
                ref: "ghcr.io/moonrake/plugin-postgres:v0.1.0",
                scope: { type: "Cluster" },
                enabled: true,
                approvedPermissions: [],
                status: {
                  phase: "Ready",
                  version: "0.1.0",
                  componentTypes: [
                    { id: "postgres", displayName: "PostgreSQL" },
                  ],
                  declaredPermissions: [],
                },
              },
            ]
          : [];
        writeJson(res, 200, list);
        return;
      }

      if (method === "POST" && url === "/api/plugins/inspect") {
        await readRequestBody(req);
        writeJson(res, 200, {
          name: "postgres",
          displayName: "PostgreSQL",
          version: "0.1.0",
          resolvedDigest: "sha256:deadbeef",
          pluginApiVersion: "v1",
          compatible: true,
          componentTypes: [{ id: "postgres", displayName: "PostgreSQL" }],
          declaredPermissions: [
            {
              apiGroups: ["batch"],
              resources: ["jobs"],
              verbs: ["create", "get", "list", "watch"],
            },
          ],
        });
        return;
      }

      if (method === "POST" && url === "/api/plugins") {
        await readRequestBody(req);
        installedPostgres = true;
        writeJson(res, 201, {
          name: "postgres",
          ref: "ghcr.io/moonrake/plugin-postgres:v0.1.0",
          scope: { type: "Cluster" },
          enabled: true,
          approvedPermissions: [
            {
              apiGroups: ["batch"],
              resources: ["jobs"],
              verbs: ["create", "get", "list", "watch"],
            },
          ],
          status: {
            phase: "Ready",
            version: "0.1.0",
            componentTypes: [{ id: "postgres", displayName: "PostgreSQL" }],
            declaredPermissions: [],
          },
        });
        return;
      }

      if (method === "GET" && url === "/api/plugins/postgres/dependents") {
        writeJson(res, 200, {
          plugin: "postgres",
          totalComponents: 1,
          projects: [
            {
              project: "demo",
              environments: [
                {
                  environment: "production",
                  components: ["pg"],
                },
              ],
            },
          ],
        });
        return;
      }

      if (method === "DELETE" && url.startsWith("/api/plugins/postgres")) {
        if (url.includes("force=true")) {
          forceDeleted = true;
          installedPostgres = false;
          res.writeHead(204);
          res.end();
          return;
        }
        writeJson(res, 409, {
          error: { code: "CONFLICT", message: "plugin has dependents" },
        });
        return;
      }

      if (
        method === "POST" &&
        url ===
          "/api/projects/demo/environments/production/components/pg/actions/postgres/query"
      ) {
        const raw = await readRequestBody(req);
        const parsed: unknown = JSON.parse(raw);
        writeJson(res, 200, {
          result: {
            columns: ["ok"],
            rows: [{ ok: 1 }],
            echoSql: isRecord(parsed) ? parsed["sql"] : undefined,
          },
        });
        return;
      }

      if (
        method === "POST" &&
        url ===
          "/api/projects/demo/environments/production/components/mq/actions/nats/watch-subject"
      ) {
        await readRequestBody(req);
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });
        res.write(
          'event: message\ndata: {"data":{"subject":"orders.1","payload":"first"}}\n\n',
        );
        res.write(
          'event: message\ndata: {"data":{"subject":"orders.2","payload":"second"}}\n\n',
        );
        res.end();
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
      context: { project: "demo", environment: "production" },
    });

    try {
      assert.equal(existsSync(workspace.configPath), true);

      // 1. Install plugin via CLI.
      const installRes = await plugins.runCli({
        workspace,
        args: [
          "plugin",
          "install",
          "ghcr.io/moonrake/plugin-postgres:v0.1.0",
          "--yes",
          "--json",
        ],
      });
      assert.equal(installRes.exitCode, 0, installRes.stderr);

      // 2. List plugins via CLI.
      const listRes = await plugins.runCli({
        workspace,
        args: ["plugin", "list", "--json"],
      });
      assert.equal(listRes.exitCode, 0, listRes.stderr);
      const listed = listRes.parseJson();
      assert.ok(Array.isArray(listed));
      assert.equal(listed.length, 1);

      // 3. Unary action via CLI.
      const actionRes = await plugins.runCli({
        workspace,
        args: [
          "action",
          "pg",
          "postgres/query",
          "--input",
          JSON.stringify({ sql: "SELECT 1;" }),
          "--json",
        ],
      });
      assert.equal(actionRes.exitCode, 0, actionRes.stderr);
      assert.match(actionRes.stdout, /SELECT 1;/);

      // 4. Streaming SSE action via streamCli.
      const streamRes = await plugins.streamCli({
        workspace,
        args: [
          "action",
          "mq",
          "nats/watch-subject",
          "--input",
          JSON.stringify({ subject: "orders.>" }),
          "--json",
        ],
        maxLines: 2,
        timeoutMs: 10_000,
      });
      assert.equal(streamRes.matched, true);
      assert.equal(streamRes.lines.length, 2);
      assert.match(streamRes.lines[0] ?? "", /orders\.1/);
      assert.match(streamRes.lines[1] ?? "", /orders\.2/);

      // 5. Blocked removal without --force, then forced removal with --force --yes.
      const blockedRes = await plugins.runCli({
        workspace,
        args: ["plugin", "remove", "postgres"],
      });
      assert.notEqual(blockedRes.exitCode, 0);
      assert.match(blockedRes.stderr, /demo/);
      assert.match(blockedRes.stderr, /pg/);

      const forceRes = await plugins.runCli({
        workspace,
        args: ["plugin", "remove", "postgres", "--force", "--yes"],
      });
      assert.equal(forceRes.exitCode, 0, forceRes.stderr);
      assert.equal(forceDeleted, true);

      // Every request carried the isolated Bearer token.
      assert.ok(seenRequests.length >= 6);
      for (const req of seenRequests) {
        assert.equal(req.auth, "Bearer e2e-test-token");
      }
    } finally {
      workspace.cleanup();
      assert.equal(existsSync(workspace.rootDir), false);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
