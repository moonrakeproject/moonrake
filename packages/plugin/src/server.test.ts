import assert from "node:assert/strict";
import * as http from "node:http";
import { describe, it } from "node:test";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { z } from "zod";
import {
  defineAction,
  defineComponentType,
  defineMigration,
  definePlugin,
} from "../dist/index.js";
import { PluginService } from "../dist/proto.js";
import { createPluginServer, PLUGIN_TOKEN_HEADER } from "../dist/server.js";

function buildTestPlugin() {
  const queryAction = defineAction({
    id: "query",
    displayName: "Run Query",
    componentTypes: ["database"],
    role: "viewer",
    mutating: false,
    input: z.object({
      sql: z.string().min(1),
      limit: z.number().int().min(1).default(10),
    }),
    output: z.object({
      sql: z.string(),
      limit: z.number().int(),
      project: z.string(),
      environment: z.string(),
      namespace: z.string(),
      component: z.string(),
      componentType: z.string(),
      actorUser: z.string(),
      actorGroups: z.array(z.string()),
      poolSize: z.unknown(),
      dbVar: z.string().optional(),
      hostOutput: z.string().optional(),
    }),
    handler: async (ctx, input) => ({
      sql: input.sql,
      limit: input.limit,
      project: ctx.project,
      environment: ctx.environment,
      namespace: ctx.namespace,
      component: ctx.component,
      componentType: ctx.componentType,
      actorUser: ctx.actor.user,
      actorGroups: [...ctx.actor.groups],
      poolSize: ctx.settings.poolSize,
      dbVar: ctx.variables.PGDATABASE,
      hostOutput: ctx.outputs.host,
    }),
  });

  const badOutputAction = defineAction({
    id: "bad-output",
    displayName: "Bad Output",
    componentTypes: ["database"],
    role: "viewer",
    mutating: false,
    input: z.object({}),
    output: z.object({ count: z.number().int().positive() }),
    handler: async () => ({ count: -5 }),
  });

  const backupAction = defineAction({
    id: "backup",
    displayName: "Stream Backup",
    componentTypes: ["database"],
    role: "deployer",
    mutating: false,
    streaming: true,
    input: z.object({ format: z.enum(["sql", "custom"]) }),
    async *handler(ctx, input) {
      yield {
        event: "started",
        data: { component: ctx.component, format: input.format },
      };
      yield {
        event: "chunk",
        binaryChunk: new TextEncoder().encode("-- pg_dump\nSELECT 1;\n"),
      };
      yield {
        event: "done",
        data: { ok: true },
      };
    },
  });

  return definePlugin({
    name: "postgres",
    displayName: "PostgreSQL",
    version: "1.4.0",
    componentTypes: [
      defineComponentType({
        id: "database",
        displayName: "Database",
        chart: "charts/postgres",
      }),
    ],
    actions: [queryAction, badOutputAction, backupAction],
  });
}

describe("createPluginServer ConnectRPC round-trip", () => {
  it("serves Health, InvokeAction, and StreamAction with token verification", async () => {
    const token = "super-secret-plugin-token-123";
    const pluginServer = createPluginServer({
      plugin: buildTestPlugin(),
      token,
      pluginApiVersion: "0.1.0",
    });

    const addr = await pluginServer.listen(0);
    try {
      const transport = createConnectTransport({
        baseUrl: addr.url,
        httpVersion: "1.1",
      });
      const client = createClient(PluginService, transport);

      // 1. Health check
      const health = await client.health({});
      assert.equal(health.status, "ok");
      assert.equal(health.pluginVersion, "1.4.0");
      assert.equal(health.pluginApiVersion, "0.1.0");

      // 2. InvokeAction rejected without token
      await assert.rejects(
        () =>
          client.invokeAction({
            action: "query",
            payloadJson: JSON.stringify({ sql: "SELECT 1" }),
          }),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.Unauthenticated,
      );

      // 3. InvokeAction rejected with wrong token (different length & same length)
      await assert.rejects(
        () =>
          client.invokeAction(
            {
              action: "query",
              payloadJson: JSON.stringify({ sql: "SELECT 1" }),
            },
            { headers: { [PLUGIN_TOKEN_HEADER]: "wrong" } },
          ),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.Unauthenticated,
      );

      await assert.rejects(
        () =>
          client.invokeAction(
            {
              action: "query",
              payloadJson: JSON.stringify({ sql: "SELECT 1" }),
            },
            {
              headers: {
                [PLUGIN_TOKEN_HEADER]: "x".repeat(token.length),
              },
            },
          ),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.Unauthenticated,
      );

      const authHeaders = { headers: { [PLUGIN_TOKEN_HEADER]: token } };

      // 4. InvokeAction succeeds with full ActionContext and valid payload
      const invokeRes = await client.invokeAction(
        {
          action: "query",
          context: {
            project: "demo",
            environment: "prod",
            namespace: "demo-prod",
            component: "db",
            componentType: "database",
            actor: { user: "alice", groups: ["admins", "devs"] },
            settings: { poolSize: 16, tls: true },
            variables: { PGDATABASE: "app" },
            outputs: { host: "db.demo-prod.svc" },
          },
          payloadJson: JSON.stringify({ sql: "SELECT 1" }),
        },
        authHeaders,
      );

      const parsedResult = JSON.parse(invokeRes.resultJson);
      assert.deepEqual(parsedResult, {
        sql: "SELECT 1",
        limit: 10,
        project: "demo",
        environment: "prod",
        namespace: "demo-prod",
        component: "db",
        componentType: "database",
        actorUser: "alice",
        actorGroups: ["admins", "devs"],
        poolSize: 16,
        dbVar: "app",
        hostOutput: "db.demo-prod.svc",
      });

      // 5. InvokeAction rejects invalid Zod input with InvalidArgument
      await assert.rejects(
        () =>
          client.invokeAction(
            {
              action: "query",
              payloadJson: JSON.stringify({ sql: "" }),
            },
            authHeaders,
          ),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.InvalidArgument,
      );

      // 6. InvokeAction rejects malformed JSON with InvalidArgument
      await assert.rejects(
        () =>
          client.invokeAction(
            {
              action: "query",
              payloadJson: "{broken-json",
            },
            authHeaders,
          ),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.InvalidArgument,
      );

      // 7. InvokeAction validates output schema -> Internal on violation
      await assert.rejects(
        () =>
          client.invokeAction(
            {
              action: "bad-output",
              payloadJson: "{}",
            },
            authHeaders,
          ),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.Internal,
      );

      // 8. Unknown action -> NotFound
      await assert.rejects(
        () =>
          client.invokeAction(
            {
              action: "does-not-exist",
              payloadJson: "{}",
            },
            authHeaders,
          ),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.NotFound,
      );

      // 9. Calling streaming action via InvokeAction -> InvalidArgument
      await assert.rejects(
        () =>
          client.invokeAction(
            {
              action: "backup",
              payloadJson: JSON.stringify({ format: "sql" }),
            },
            authHeaders,
          ),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.InvalidArgument,
      );

      // 10. StreamAction rejects missing token
      await assert.rejects(
        async () => {
          for await (const _msg of client.streamAction({
            action: "backup",
            payloadJson: JSON.stringify({ format: "sql" }),
          })) {
            // should not receive
          }
        },
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.Unauthenticated,
      );

      // 11. StreamAction delivers multi-event JSON + binaryChunk
      const received: Array<{
        event: string;
        dataJson: string;
        binaryText: string;
      }> = [];
      for await (const msg of client.streamAction(
        {
          action: "backup",
          context: {
            project: "demo",
            environment: "prod",
            namespace: "demo-prod",
            component: "db",
            componentType: "database",
          },
          payloadJson: JSON.stringify({ format: "sql" }),
        },
        authHeaders,
      )) {
        received.push({
          event: msg.event,
          dataJson: msg.dataJson,
          binaryText: new TextDecoder().decode(msg.binaryChunk),
        });
      }

      assert.equal(received.length, 3);
      assert.equal(received[0]?.event, "started");
      assert.deepEqual(JSON.parse(received[0]?.dataJson ?? "{}"), {
        component: "db",
        format: "sql",
      });
      assert.equal(received[1]?.event, "chunk");
      assert.equal(received[1]?.binaryText, "-- pg_dump\nSELECT 1;\n");
      assert.equal(received[2]?.event, "done");
      assert.deepEqual(JSON.parse(received[2]?.dataJson ?? "{}"), { ok: true });

      // 12. Calling unary action via StreamAction -> InvalidArgument
      await assert.rejects(
        async () => {
          for await (const _msg of client.streamAction(
            {
              action: "query",
              payloadJson: JSON.stringify({ sql: "SELECT 1" }),
            },
            authHeaders,
          )) {
            // should not receive
          }
        },
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.InvalidArgument,
      );
    } finally {
      await pluginServer.close();
    }
  });

  it("exposes raw Node HTTP handler and falls back to MOONRAKE_PLUGIN_TOKEN env", async () => {
    const prevToken = process.env.MOONRAKE_PLUGIN_TOKEN;
    process.env.MOONRAKE_PLUGIN_TOKEN = "env-secret-token";

    const pluginServer = createPluginServer({
      plugin: buildTestPlugin(),
    });
    const rawServer = http.createServer(pluginServer.handler);

    await new Promise<void>((resolve) => {
      rawServer.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const address = rawServer.address();
      assert.ok(address !== null && typeof address !== "string");
      const transport = createConnectTransport({
        baseUrl: `http://127.0.0.1:${address.port}`,
        httpVersion: "1.1",
      });
      const client = createClient(PluginService, transport);

      await assert.rejects(
        () =>
          client.invokeAction({
            action: "query",
            payloadJson: JSON.stringify({ sql: "SELECT 1" }),
          }),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.Unauthenticated,
      );

      const res = await client.invokeAction(
        {
          action: "query",
          payloadJson: JSON.stringify({ sql: "SELECT 42" }),
        },
        { headers: { [PLUGIN_TOKEN_HEADER]: "env-secret-token" } },
      );
      assert.equal(JSON.parse(res.resultJson).sql, "SELECT 42");
    } finally {
      if (prevToken === undefined) {
        delete process.env.MOONRAKE_PLUGIN_TOKEN;
      } else {
        process.env.MOONRAKE_PLUGIN_TOKEN = prevToken;
      }
      await new Promise<void>((resolve, reject) => {
        rawServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("runs ordered MigrateSettings chains with token auth and error handling", async () => {
    const token = "migrate-token-xyz";
    const pluginServer = createPluginServer({
      plugin: buildTestPlugin(),
      token,
      migrations: {
        database: [
          defineMigration({
            from: 1,
            to: 2,
            up: (settings) => {
              const next = { ...settings };
              if ("storage" in next) {
                next.storageSize = next.storage;
                delete next.storage;
              }
              return next;
            },
          }),
          defineMigration({
            from: 2,
            to: 3,
            up: async (settings) => ({
              ...settings,
              poolSize: Number(settings.poolSize ?? 20),
              region: settings.region ?? "default",
            }),
          }),
        ],
      },
    });

    const addr = await pluginServer.listen(0);
    try {
      const transport = createConnectTransport({
        baseUrl: addr.url,
        httpVersion: "1.1",
      });
      const client = createClient(PluginService, transport);
      const headers = { [PLUGIN_TOKEN_HEADER]: token };

      // Missing token rejected.
      await assert.rejects(
        () =>
          client.migrateSettings({
            componentType: "database",
            fromVersion: 1,
            toVersion: 3,
            settingsJson: JSON.stringify({ storage: "10Gi" }),
          }),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.Unauthenticated,
      );

      // Multi-step chain v1 -> v2 -> v3.
      const migrated = await client.migrateSettings(
        {
          componentType: "database",
          fromVersion: 1,
          toVersion: 3,
          settingsJson: JSON.stringify({ storage: "20Gi", poolSize: "50" }),
        },
        { headers },
      );
      assert.deepEqual(JSON.parse(migrated.settingsJson), {
        storageSize: "20Gi",
        poolSize: 50,
        region: "default",
      });

      // Raw Connect JSON wire request (same format sent by the Go operator).
      const rawRes = await fetch(
        `${addr.url}/moonrake.plugin.v1.PluginService/MigrateSettings`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "connect-protocol-version": "1",
            [PLUGIN_TOKEN_HEADER]: token,
          },
          body: JSON.stringify({
            componentType: "database",
            fromVersion: 1,
            toVersion: 2,
            settingsJson: JSON.stringify({ storage: "5Gi" }),
          }),
        },
      );
      assert.equal(rawRes.status, 200);
      const rawBody = await rawRes.json();
      assert.deepEqual(JSON.parse(rawBody.settingsJson), {
        storageSize: "5Gi",
      });

      // Same version is a no-op.
      const noop = await client.migrateSettings(
        {
          componentType: "database",
          fromVersion: 3,
          toVersion: 3,
          settingsJson: JSON.stringify({ storageSize: "5Gi" }),
        },
        { headers },
      );
      assert.deepEqual(JSON.parse(noop.settingsJson), { storageSize: "5Gi" });

      // Downgrade rejected.
      await assert.rejects(
        () =>
          client.migrateSettings(
            {
              componentType: "database",
              fromVersion: 3,
              toVersion: 2,
              settingsJson: "{}",
            },
            { headers },
          ),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.InvalidArgument,
      );

      // Missing migration path rejected.
      await assert.rejects(
        () =>
          client.migrateSettings(
            {
              componentType: "database",
              fromVersion: 1,
              toVersion: 4,
              settingsJson: "{}",
            },
            { headers },
          ),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.FailedPrecondition,
      );
    } finally {
      await pluginServer.close();
    }
  });
});
