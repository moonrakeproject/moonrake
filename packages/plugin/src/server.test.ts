import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { z } from "zod";
import {
  defineComponent,
  definePlugin,
  PluginError,
  type PluginErrorCode,
} from "../dist/index.js";
import { PluginService } from "../dist/proto.js";
import { createPluginServer, PLUGIN_TOKEN_HEADER } from "../dist/server.js";
import { createTestCaller, createTestServer } from "../dist/test.js";

function buildTestPlugin(eventsLog?: string[]) {
  const database = defineComponent({
    displayName: "Database",
    workload: { kind: "stateful", image: "postgres:16-alpine" },
    settings: z.object({
      poolSize: z.number().int().default(8),
      tls: z.boolean().default(false),
    }),
    outputs: {
      host: "{{ .ServiceHost }}",
    },
    async use({ ctx, next }) {
      eventsLog?.push("mw:enter");
      try {
        return await next({
          dsn: `postgres://${ctx.outputs.host || "localhost"}?pool=${ctx.settings.poolSize}`,
        });
      } finally {
        eventsLog?.push("mw:exit");
      }
    },
  });

  return definePlugin({
    name: "postgres",
    displayName: "PostgreSQL",
    version: "1.4.0",
    components: { database },
    actions: {
      sql: {
        query: database.query
          .input(
            z.object({
              sql: z.string().min(1),
              limit: z.number().int().min(1).default(10),
            }),
          )
          .output(
            z.object({
              sql: z.string(),
              limit: z.number().int(),
              dsn: z.string(),
              project: z.string(),
              environment: z.string(),
              namespace: z.string(),
              component: z.string(),
              componentType: z.string(),
              actorUser: z.string(),
              actorGroups: z.array(z.string()),
              poolSize: z.number(),
              dbVar: z.string().optional(),
              hostOutput: z.string().optional(),
            }),
          )
          .handler(({ ctx, input }) => ({
            sql: input.sql,
            limit: input.limit,
            dsn: ctx.dsn,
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
          })),
        badOutput: database.query
          .output(z.object({ count: z.number().int().positive() }))
          .handler(() => ({ count: -5 })),
        failWith: database.mutation
          .input(
            z.object({
              code: z.enum([
                "BAD_REQUEST",
                "UNAUTHORIZED",
                "FORBIDDEN",
                "NOT_FOUND",
                "CONFLICT",
                "PRECONDITION_FAILED",
                "UNAVAILABLE",
                "INTERNAL",
              ]),
            }),
          )
          .handler(({ input }) => {
            throw new PluginError(input.code, `Triggered ${input.code}`);
          }),
      },
      backups: {
        stream: database.stream
          .role("deployer")
          .input(z.object({ format: z.enum(["sql", "custom"]) }))
          .handler(async function* ({ ctx, input }) {
            yield {
              event: "started",
              data: {
                component: ctx.component,
                format: input.format,
                dsn: ctx.dsn,
              },
            };
            yield {
              event: "chunk",
              binaryChunk: new TextEncoder().encode("-- pg_dump\nSELECT 1;\n"),
            };
            yield {
              event: "done",
              data: { ok: true },
            };
          }),
      },
    },
  });
}

describe("createPluginServer ConnectRPC round-trip", () => {
  it("serves Health, InvokeAction, and StreamAction with middleware, token auth, and PluginError mapping", async () => {
    const eventsLog: string[] = [];
    const token = "super-secret-plugin-token-123";
    const pluginServer = createPluginServer({
      plugin: buildTestPlugin(eventsLog),
      token,
      pluginApiVersion: "0.1.0",
    });

    // Verify MigrateSettings is completely removed from the proto service
    assert.equal("migrateSettings" in PluginService.method, false);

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

      // 2. InvokeAction rejected without token / wrong token
      await assert.rejects(
        () =>
          client.invokeAction({
            action: "sql-query",
            payloadJson: JSON.stringify({ sql: "SELECT 1" }),
          }),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.Unauthenticated,
      );

      await assert.rejects(
        () =>
          client.invokeAction(
            {
              action: "sql-query",
              payloadJson: JSON.stringify({ sql: "SELECT 1" }),
            },
            { headers: { [PLUGIN_TOKEN_HEADER]: "x".repeat(token.length) } },
          ),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.Unauthenticated,
      );

      const authHeaders = { headers: { [PLUGIN_TOKEN_HEADER]: token } };

      // 3. InvokeAction succeeds with full ActionContext and component middleware
      const invokeRes = await client.invokeAction(
        {
          action: "sql-query",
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

      assert.deepEqual(JSON.parse(invokeRes.resultJson), {
        sql: "SELECT 1",
        limit: 10,
        dsn: "postgres://db.demo-prod.svc?pool=16",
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
      assert.deepEqual(eventsLog, ["mw:enter", "mw:exit"]);

      // 4. All PluginError codes map to exact ConnectError codes
      const expectedMapping: readonly (readonly [PluginErrorCode, Code])[] = [
        ["BAD_REQUEST", Code.InvalidArgument],
        ["UNAUTHORIZED", Code.Unauthenticated],
        ["FORBIDDEN", Code.PermissionDenied],
        ["NOT_FOUND", Code.NotFound],
        ["CONFLICT", Code.AlreadyExists],
        ["PRECONDITION_FAILED", Code.FailedPrecondition],
        ["UNAVAILABLE", Code.Unavailable],
        ["INTERNAL", Code.Internal],
      ];

      for (const [pluginCode, connectCode] of expectedMapping) {
        await assert.rejects(
          () =>
            client.invokeAction(
              {
                action: "sql-fail-with",
                payloadJson: JSON.stringify({ code: pluginCode }),
              },
              authHeaders,
            ),
          (err: unknown) =>
            err instanceof ConnectError &&
            err.code === connectCode &&
            err.rawMessage === `Triggered ${pluginCode}`,
        );
      }

      // 5. Invalid Standard Schema input -> InvalidArgument
      await assert.rejects(
        () =>
          client.invokeAction(
            {
              action: "sql-query",
              payloadJson: JSON.stringify({ sql: "" }),
            },
            authHeaders,
          ),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.InvalidArgument,
      );

      // 6. Invalid output -> Internal
      await assert.rejects(
        () =>
          client.invokeAction(
            {
              action: "sql-bad-output",
              payloadJson: "{}",
            },
            authHeaders,
          ),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.Internal,
      );

      // 7. Unknown action -> NotFound
      await assert.rejects(
        () =>
          client.invokeAction(
            { action: "does-not-exist", payloadJson: "{}" },
            authHeaders,
          ),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.NotFound,
      );

      // 8. StreamAction delivers multi-event JSON + binaryChunk with middleware lifecycle
      eventsLog.length = 0;
      const received: Array<{
        event: string;
        dataJson: string;
        binaryText: string;
      }> = [];
      for await (const msg of client.streamAction(
        {
          action: "backups-stream",
          context: {
            project: "demo",
            environment: "prod",
            namespace: "demo-prod",
            component: "db",
            componentType: "database",
            settings: { poolSize: 12 },
            outputs: { host: "db.internal" },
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
      assert.deepEqual(JSON.parse(received[0]?.dataJson ?? "{}"), {
        component: "db",
        format: "sql",
        dsn: "postgres://db.internal?pool=12",
      });
      assert.equal(received[1]?.binaryText, "-- pg_dump\nSELECT 1;\n");
      assert.deepEqual(JSON.parse(received[2]?.dataJson ?? "{}"), { ok: true });
      assert.deepEqual(eventsLog, ["mw:enter", "mw:exit"]);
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
            action: "sql-query",
            payloadJson: JSON.stringify({ sql: "SELECT 1" }),
          }),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.Unauthenticated,
      );

      const res = await client.invokeAction(
        {
          action: "sql-query",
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
});

describe("@moonrake/plugin/test createTestServer", () => {
  it("runs a real loopback ConnectRPC server with typed caller and Symbol.asyncDispose", async () => {
    const plugin = buildTestPlugin();
    const srv = await createTestServer(plugin, {
      token: "loopback-token",
      context: {
        project: "acme",
        environment: "staging",
        component: "orders-db",
        settings: { poolSize: 32, tls: true },
        outputs: { host: "orders-db.staging.svc" },
      },
    });

    try {
      assert.ok(srv.url.startsWith("http://127.0.0.1:"));
      assert.ok(srv.port > 0);

      const res = await srv.caller.sql.query({ sql: "SELECT now()" });
      assert.equal(res.sql, "SELECT now()");
      assert.equal(res.limit, 10);
      assert.equal(res.dsn, "postgres://orders-db.staging.svc?pool=32");
      assert.equal(res.project, "acme");

      const chunks: string[] = [];
      for await (const ev of srv.caller.backups.stream({ format: "custom" })) {
        chunks.push(ev.event);
      }
      assert.deepEqual(chunks, ["started", "chunk", "done"]);

      await assert.rejects(
        () => srv.caller.sql.failWith({ code: "FORBIDDEN" }),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.PermissionDenied,
      );
    } finally {
      await srv[Symbol.asyncDispose]();
    }
  });
});

describe("moonrake-serve binary", () => {
  it("auto-discovers src/plugin.ts, serves /healthz, and handles ConnectRPC actions with token auth", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "moonrake-serve-test-"));
    const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const serveBinPath = join(packageDir, "dist", "serve-bin.js");
    const pluginSdkUrl = pathToFileURL(
      join(packageDir, "dist", "index.js"),
    ).href;

    mkdirSync(join(tempDir, "src"), { recursive: true });
    writeFileSync(
      join(tempDir, "src", "plugin.ts"),
      `import { definePlugin, defineTarget } from ${JSON.stringify(pluginSdkUrl)};

const anyTarget = defineTarget("*");

export const plugin = definePlugin({
  name: "serve-fixture",
  version: "0.2.0",
  actions: {
    ping: anyTarget.query.handler(({ ctx }) => ({
      pong: true,
      component: ctx.component,
    })),
  },
});

export default plugin;
`,
      "utf8",
    );

    const token = "serve-bin-secret";
    const child = spawn(
      process.execPath,
      [serveBinPath, "--host", "127.0.0.1", "--port", "0", "--token", token],
      {
        cwd: tempDir,
        env: { ...process.env, PORT: "", HOST: "", MOONRAKE_PLUGIN_TOKEN: "" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    try {
      const listeningUrl = await new Promise<string>(
        (resolveUrl, rejectUrl) => {
          let stdoutBuf = "";
          let stderrBuf = "";
          const timeout = setTimeout(() => {
            rejectUrl(
              new Error(
                `Timed out waiting for moonrake-serve. stdout=${stdoutBuf} stderr=${stderrBuf}`,
              ),
            );
          }, 10_000);

          child.stdout.on("data", (chunk: Buffer) => {
            stdoutBuf += chunk.toString("utf8");
            const match = /listening on (http:\/\/[^\s]+)/.exec(stdoutBuf);
            if (match?.[1]) {
              clearTimeout(timeout);
              resolveUrl(match[1]);
            }
          });

          child.stderr.on("data", (chunk: Buffer) => {
            stderrBuf += chunk.toString("utf8");
          });

          child.once("exit", (code) => {
            clearTimeout(timeout);
            rejectUrl(
              new Error(
                `moonrake-serve exited early with code ${code}. stdout=${stdoutBuf} stderr=${stderrBuf}`,
              ),
            );
          });
        },
      );

      // 1. GET /healthz returns 200 JSON payload
      const healthRes = await fetch(`${listeningUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), {
        status: "ok",
        plugin: "serve-fixture",
        version: "0.2.0",
      });

      // 2. HEAD /healthz returns 200
      const headRes = await fetch(`${listeningUrl}/healthz`, {
        method: "HEAD",
      });
      assert.equal(headRes.status, 200);

      // 3. ConnectRPC endpoints work with token auth
      const transport = createConnectTransport({
        baseUrl: listeningUrl,
        httpVersion: "1.1",
      });
      const client = createClient(PluginService, transport);

      const rpcHealth = await client.health({});
      assert.equal(rpcHealth.status, "ok");
      assert.equal(rpcHealth.pluginVersion, "0.2.0");

      await assert.rejects(
        () =>
          client.invokeAction({
            action: "ping",
            payloadJson: "{}",
          }),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.Unauthenticated,
      );

      const res = await client.invokeAction(
        {
          action: "ping",
          context: { component: "demo-comp" },
          payloadJson: "{}",
        },
        { headers: { [PLUGIN_TOKEN_HEADER]: token } },
      );
      assert.deepEqual(JSON.parse(res.resultJson), {
        pong: true,
        component: "demo-comp",
      });
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolveExit) => {
          child.once("exit", () => resolveExit());
        });
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("createPluginServer hardening regressions", () => {
  it("passes undefined for empty payloadJson to optional schemas identically across caller and ConnectRPC", async () => {
    const comp = defineComponent({
      displayName: "OptionalInput",
      workload: { kind: "stateless", image: "nginx:alpine" },
    });

    const plugin = definePlugin({
      name: "opt-input-test",
      version: "1.0.0",
      components: { comp },
      actions: {
        list: comp.query
          .input(z.object({ limit: z.number().int().positive() }).optional())
          .handler(({ input }) => ({
            hadInput: input !== undefined,
            limit: input?.limit ?? 25,
          })),
      },
      backend: {
        image: "ghcr.io/moonrakeproject/opt-input-test:1.0.0",
        healthPath: "/readyz",
      },
    });

    const caller = createTestCaller(plugin);
    assert.deepEqual(await caller.list(), { hadInput: false, limit: 25 });
    assert.deepEqual(await caller.list({ limit: 5 }), {
      hadInput: true,
      limit: 5,
    });

    const srv = await createTestServer(plugin);
    try {
      assert.deepEqual(await srv.caller.list(), { hadInput: false, limit: 25 });
      assert.deepEqual(await srv.caller.list({ limit: 5 }), {
        hadInput: true,
        limit: 5,
      });

      // Custom backend.healthPath is served directly by createPluginServer
      const readyRes = await fetch(`${srv.url}/readyz`);
      assert.equal(readyRes.status, 200);
      assert.deepEqual(await readyRes.json(), {
        status: "ok",
        plugin: "opt-input-test",
        version: "1.0.0",
      });
    } finally {
      await srv.close();
    }
  });

  it("rejects explicit empty string tokens at startup", () => {
    const plugin = buildTestPlugin();
    assert.throws(
      () => createPluginServer({ plugin, token: "" }),
      /Plugin token must not be empty/,
    );

    const prevToken = process.env.MOONRAKE_PLUGIN_TOKEN;
    process.env.MOONRAKE_PLUGIN_TOKEN = "";
    try {
      assert.throws(
        () => createPluginServer({ plugin }),
        /MOONRAKE_PLUGIN_TOKEN must not be empty/,
      );
    } finally {
      if (prevToken === undefined) {
        delete process.env.MOONRAKE_PLUGIN_TOKEN;
      } else {
        process.env.MOONRAKE_PLUGIN_TOKEN = prevToken;
      }
    }
  });

  it("returns HTTP 400 JSON for malformed request targets without crashing the server", async () => {
    const token = "malformed-url-test-token";
    const pluginServer = createPluginServer({
      plugin: buildTestPlugin(),
      token,
    });
    const addr = await pluginServer.listen(0);

    const sendRawRequest = (
      rawRequest: string,
    ): Promise<{ statusCode: number; headers: string; body: string }> =>
      new Promise((resolveResponse, rejectResponse) => {
        const socket = net.createConnection({
          host: addr.host,
          port: addr.port,
        });
        const chunks: Buffer[] = [];
        socket.once("error", rejectResponse);
        socket.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        socket.once("end", () => {
          const response = Buffer.concat(chunks).toString("utf8");
          const sepIndex = response.indexOf("\r\n\r\n");
          const headerSection =
            sepIndex === -1 ? response : response.slice(0, sepIndex);
          const body = sepIndex === -1 ? "" : response.slice(sepIndex + 4);
          const statusLine = headerSection.split("\r\n", 1)[0] ?? "";
          const statusMatch = /^HTTP\/1\.\d (\d{3})\b/.exec(statusLine);
          resolveResponse({
            statusCode: statusMatch ? Number(statusMatch[1]) : 0,
            headers: headerSection.toLowerCase(),
            body,
          });
        });
        socket.write(rawRequest);
      });

    try {
      const malformedTargets: readonly string[] = [
        "//[::1",
        "http://[invalid",
        "http://:80/foo",
      ];

      for (const target of malformedTargets) {
        const res = await sendRawRequest(
          `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
        );
        assert.equal(
          res.statusCode,
          400,
          `expected 400 for malformed target ${target}`,
        );
        assert.match(
          res.headers,
          /content-type:\s*application\/json;\s*charset=utf-8/,
        );
        assert.deepEqual(JSON.parse(res.body), {
          error: "Invalid request URL",
        });
      }

      // Malformed Host header on a ConnectRPC route must also return 400 without crashing
      const badHostRes = await sendRawRequest(
        "POST /moonrake.plugin.v1.PluginService/Health HTTP/1.1\r\nHost: [invalid\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
      );
      assert.equal(badHostRes.statusCode, 400);
      assert.match(
        badHostRes.headers,
        /content-type:\s*application\/json;\s*charset=utf-8/,
      );
      assert.deepEqual(JSON.parse(badHostRes.body), {
        error: "Invalid request",
      });

      // Normal /healthz and ConnectRPC requests continue working cleanly
      const healthRes = await fetch(`${addr.url}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), {
        status: "ok",
        plugin: "postgres",
        version: "1.4.0",
      });

      const headHealthRes = await fetch(`${addr.url}/healthz`, {
        method: "HEAD",
      });
      assert.equal(headHealthRes.status, 200);

      const transport = createConnectTransport({
        baseUrl: addr.url,
        httpVersion: "1.1",
      });
      const client = createClient(PluginService, transport);

      const rpcHealth = await client.health({});
      assert.equal(rpcHealth.status, "ok");
      assert.equal(rpcHealth.pluginVersion, "1.4.0");

      const invokeRes = await client.invokeAction(
        {
          action: "sql-query",
          payloadJson: JSON.stringify({ sql: "SELECT 1" }),
        },
        { headers: { [PLUGIN_TOKEN_HEADER]: token } },
      );
      assert.equal(JSON.parse(invokeRes.resultJson).sql, "SELECT 1");
    } finally {
      await pluginServer.close();
    }
  });
});
