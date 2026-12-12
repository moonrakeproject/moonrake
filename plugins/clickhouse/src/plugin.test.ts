import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as http from "node:http";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createCanProxy,
  PluginError,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import { PLUGIN_TOKEN_HEADER } from "@moonrake/plugin/server";
import { createTestCaller, createTestServer } from "@moonrake/plugin/test";
import panels from "./panels.ts";
import { plugin } from "./plugin.ts";

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

interface MockClickHouseServer {
  readonly baseUrl: string;
  readonly requests: CapturedRequest[];
  readonly close: () => Promise<void>;
}

const EXPECTED_AUTH_HEADER = `Basic ${Buffer.from("analytics:ch-secret-pass").toString("base64")}`;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        out[key] = canonicalize(entry);
      }
    }
    return out;
  }
  return value;
}

async function startMockClickHouse(): Promise<MockClickHouseServer> {
  const requests: CapturedRequest[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const reqUrl = req.url ?? "/";
      requests.push({
        method: req.method ?? "GET",
        url: reqUrl,
        headers: req.headers,
        body,
      });

      const parsedUrl = new URL(reqUrl, "http://127.0.0.1");
      if (req.headers["authorization"] !== EXPECTED_AUTH_HEADER) {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end(
          "Code: 516. DB::Exception: analytics: Authentication failed. (AUTHENTICATION_FAILED) (version 24.8.1.1)",
        );
        return;
      }

      if (body.trim().toUpperCase().startsWith("BAD SQL")) {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end(
          "Code: 62. DB::Exception: Syntax error: failed at position 1. (SYNTAX_ERROR) (version 24.8.1.1)",
        );
        return;
      }

      if (body.includes("FROM system.parts")) {
        if (parsedUrl.searchParams.get("readonly") !== "1") {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("Expected readonly=1 for system.parts query");
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json",
          "X-ClickHouse-Format": "JSON",
        });
        res.end(
          JSON.stringify({
            meta: [
              { name: "database", type: "String" },
              { name: "table", type: "String" },
              { name: "rows", type: "UInt64" },
              { name: "bytes_on_disk", type: "UInt64" },
              { name: "data_uncompressed_bytes", type: "UInt64" },
              { name: "compression_ratio", type: "Float64" },
              { name: "parts_count", type: "UInt64" },
            ],
            data: [
              {
                database: "analytics",
                table: "events",
                rows: "1250000",
                bytes_on_disk: "4194304",
                data_uncompressed_bytes: "20971520",
                compression_ratio: 5,
                parts_count: "8",
              },
              {
                database: "analytics",
                table: "metrics",
                rows: "500000",
                bytes_on_disk: "1048576",
                data_uncompressed_bytes: "3145728",
                compression_ratio: 3,
                parts_count: "4",
              },
            ],
            rows: 2,
            statistics: {
              elapsed: 0.0085,
              rows_read: 12,
              bytes_read: 2048,
            },
          }),
        );
        return;
      }

      if (body.trim().toUpperCase().startsWith("CREATE TABLE")) {
        if (parsedUrl.searchParams.get("readonly") === "1") {
          res.writeHead(403, { "content-type": "text/plain" });
          res.end(
            "Code: 164. DB::Exception: Cannot execute query in readonly mode. (READONLY) (version 24.8.1.1)",
          );
          return;
        }
        res.writeHead(200, {
          "content-type": "text/plain",
          "X-ClickHouse-Summary": JSON.stringify({
            read_rows: "0",
            read_bytes: "0",
            elapsed_ns: "4200000",
          }),
        });
        res.end("");
        return;
      }

      res.writeHead(200, {
        "content-type": "application/json",
        "X-ClickHouse-Format": "JSON",
      });
      res.end(
        JSON.stringify({
          meta: [
            { name: "id", type: "UInt64" },
            { name: "event", type: "String" },
          ],
          data: [
            { id: "1", event: "signup" },
            { id: "2", event: "deploy" },
          ],
          rows: 2,
          statistics: {
            elapsed: 0.0124,
            rows_read: 2,
            bytes_read: 512,
          },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== "string");

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function callConnectRpc(args: {
  readonly baseUrl: string;
  readonly method: string;
  readonly body: unknown;
  readonly token?: string;
}): Promise<{
  readonly status: number;
  readonly json: Record<string, unknown>;
}> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "connect-protocol-version": "1",
  };
  if (args.token !== undefined) {
    headers[PLUGIN_TOKEN_HEADER] = args.token;
  }

  const res = await fetch(
    `${args.baseUrl}/moonrake.plugin.v1.PluginService/${args.method}`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(args.body),
    },
  );
  const parsed: unknown = await res.json();
  assert.ok(isPlainRecord(parsed));
  return { status: res.status, json: parsed };
}

describe("clickhouse plugin", () => {
  it("serializes a valid manifest with zero K8s permissions, lazy panels, and matching schema snapshot", () => {
    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
      uiEntry: "entry.js",
      pluginApiVersion: "0.1.0",
    });

    assert.equal(manifest.name, "clickhouse");
    assert.equal(manifest.uiEntry, "entry.js");
    assert.equal(manifest.componentTypes.length, 1);
    assert.equal(manifest.componentTypes[0]?.id, "clickhouse");
    assert.equal(manifest.componentTypes[0]?.schemaVersion, 1);
    assert.equal(manifest.declaredPermissions, undefined);

    const outputNames = manifest.componentTypes[0]?.outputs.map((o) => o.name);
    assert.deepEqual(outputNames, [
      "CLICKHOUSE_HOST",
      "CLICKHOUSE_HTTP_PORT",
      "CLICKHOUSE_NATIVE_PORT",
      "CLICKHOUSE_DATABASE",
      "CLICKHOUSE_USER",
      "CLICKHOUSE_PASSWORD",
      "CLICKHOUSE_URL",
    ]);

    const sensitiveOutputs = manifest.componentTypes[0]?.outputs
      .filter((o) => o.sensitive)
      .map((o) => o.name);
    assert.deepEqual(sensitiveOutputs, [
      "CLICKHOUSE_PASSWORD",
      "CLICKHOUSE_URL",
    ]);

    assert.deepEqual(
      manifest.actions.map((a) => ({
        id: a.id,
        role: a.role,
        mutating: a.mutating,
      })),
      [
        { id: "query", role: "viewer", mutating: false },
        { id: "execute", role: "editor", mutating: true },
        { id: "table-sizes", role: "viewer", mutating: false },
      ],
    );

    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["sql-console", "tables"],
    );

    const canQueryOnly = createCanProxy<typeof plugin.actions>(
      new Set(["query"]),
    );
    const defaultVersion: "25.3" = "25.3";
    const panelVisibilityCtx = {
      can: canQueryOnly,
      settings: {
        version: defaultVersion,
        database: "default",
        username: "default",
        storageSize: "20Gi",
        maxMemoryUsageGb: 4,
        cpu: "1000m",
        memory: "2Gi",
      },
      component: {
        name: "analytics-ch",
        type: "clickhouse",
        project: "demo",
        environment: "prod",
      },
    };
    assert.equal(panels[0]?.visible?.(panelVisibilityCtx), true);
    assert.equal(panels[1]?.visible?.(panelVisibilityCtx), false);

    const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));
    const snapshotPath = join(
      pluginDir,
      "migrations",
      "meta",
      "clickhouse_v1.snapshot.json",
    );
    const snapshotRaw: unknown = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.ok(isPlainRecord(snapshotRaw));
    assert.deepEqual(
      canonicalize(snapshotRaw),
      canonicalize(manifest.componentTypes[0]?.settingsSchema),
    );
  });

  it("invokes query, execute, and tableSizes in-process via createTestCaller", async () => {
    const mockCh = await startMockClickHouse();

    try {
      const caller = createTestCaller(plugin, {
        project: "demo",
        environment: "prod",
        component: "analytics-ch",
        componentType: "clickhouse",
        settings: { database: "analytics", username: "analytics" },
        outputs: {
          CLICKHOUSE_URL: `${mockCh.baseUrl}/analytics`,
          CLICKHOUSE_DATABASE: "analytics",
          CLICKHOUSE_USER: "analytics",
          CLICKHOUSE_PASSWORD: "ch-secret-pass",
        },
      });

      const queryData = await caller.query({
        sql: "SELECT id, event FROM events;",
        limit: 100,
      });
      assert.equal(queryData.rowCount, 2);
      assert.deepEqual(queryData.statistics, {
        elapsed: 0.0124,
        rows_read: 2,
        bytes_read: 512,
      });

      const lastQueryReq = mockCh.requests[0];
      assert.ok(lastQueryReq !== undefined);
      const queryReqUrl = new URL(lastQueryReq.url, mockCh.baseUrl);
      assert.equal(queryReqUrl.searchParams.get("readonly"), "1");
      assert.equal(queryReqUrl.searchParams.get("database"), "analytics");
      assert.equal(queryReqUrl.searchParams.get("default_format"), "JSON");
      assert.equal(queryReqUrl.searchParams.get("max_result_rows"), "100");
      assert.equal(lastQueryReq.headers["authorization"], EXPECTED_AUTH_HEADER);
      assert.equal(lastQueryReq.body, "SELECT id, event FROM events");

      const execData = await caller.execute({
        sql: "CREATE TABLE events (id UInt64) ENGINE = MergeTree ORDER BY id",
      });
      assert.equal(execData.rowCount, 0);
      assert.equal(execData.statistics.elapsed, 0.0042);
      const execReq = mockCh.requests[1];
      assert.ok(execReq !== undefined);
      const execReqUrl = new URL(execReq.url, mockCh.baseUrl);
      assert.equal(execReqUrl.searchParams.get("readonly"), null);

      const sizesData = await caller.tableSizes();
      assert.equal(sizesData.totalRows, 1750000);
      assert.equal(sizesData.totalBytesOnDisk, 5242880);
      assert.equal(sizesData.totalUncompressedBytes, 24117248);
      assert.equal(sizesData.tables.length, 2);

      await assert.rejects(
        () => caller.query({ sql: "CREATE TABLE blocked (id UInt64)" }),
        (err: unknown) => {
          assert.ok(err instanceof PluginError);
          assert.equal(err.code, "FORBIDDEN");
          return true;
        },
      );

      await assert.rejects(
        () => caller.query({ sql: "BAD SQL" }),
        (err: unknown) => {
          assert.ok(err instanceof PluginError);
          assert.equal(err.code, "BAD_REQUEST");
          return true;
        },
      );
    } finally {
      await mockCh.close();
    }
  });

  it("handles query, execute, and tableSizes over ConnectRPC via createTestServer", async () => {
    const mockCh = await startMockClickHouse();
    const token = "clickhouse-test-token";
    const testServer = await createTestServer(plugin, {
      token,
      pluginApiVersion: "0.1.0",
      context: {
        project: "demo",
        environment: "prod",
        namespace: "demo-prod",
        component: "analytics-ch",
        componentType: "clickhouse",
        actor: { user: "alice", groups: ["editors"] },
        settings: { database: "analytics", username: "analytics" },
        outputs: {
          CLICKHOUSE_URL: `${mockCh.baseUrl}/analytics`,
          CLICKHOUSE_DATABASE: "analytics",
          CLICKHOUSE_USER: "analytics",
          CLICKHOUSE_PASSWORD: "ch-secret-pass",
        },
      },
    });

    try {
      // 1. Health RPC
      const health = await callConnectRpc({
        baseUrl: testServer.url,
        method: "Health",
        body: {},
      });
      assert.equal(health.status, 200);
      assert.equal(health.json["status"], "ok");
      assert.equal(health.json["pluginVersion"], "0.1.0");

      // 2. Unauthorized InvokeAction rejected
      const unauth = await callConnectRpc({
        baseUrl: testServer.url,
        method: "InvokeAction",
        body: {
          action: "query",
          payloadJson: JSON.stringify({ sql: "SELECT 1" }),
        },
      });
      assert.equal(unauth.status, 401);

      // 3. Typed ConnectRPC calls via testServer.caller
      const queryData = await testServer.caller.query({
        sql: "SELECT id, event FROM events;",
        limit: 50,
      });
      assert.equal(queryData.rowCount, 2);
      assert.equal(queryData.columns.length, 2);

      const execData = await testServer.caller.execute({
        sql: "CREATE TABLE events (id UInt64) ENGINE = MergeTree ORDER BY id",
      });
      assert.equal(execData.rowCount, 0);

      const sizesData = await testServer.caller.tableSizes({});
      assert.equal(sizesData.tables.length, 2);
      assert.equal(sizesData.totalRows, 1750000);
    } finally {
      await testServer.close();
      await mockCh.close();
    }
  });
});
