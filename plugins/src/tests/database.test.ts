import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { describe, it } from "node:test";
import {
  ActionValidationError,
  PluginError,
  type PluginErrorCode,
} from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import type { ClientConfig, FieldDef, QueryResult } from "pg";
import { executeSql } from "../actions/database/sql/execute.ts";
import {
  normalizeQueryResult,
  type PgQueryResultLike,
  runSqlQuery,
  type SqlQueryClient,
} from "../actions/database/sql/query.ts";
import {
  createWithPg,
  PG_CONNECT_TIMEOUT_MS,
  PG_QUERY_TIMEOUT_MS,
  type PgClientLike,
  resolvePgConfig,
} from "../components/database/index.ts";
import plugin from "../plugin.ts";

describe("@moonrake/plugins (database)", () => {
  const t = testPlugin(plugin);

  it("exposes database panels and actions in the unified manifest", () => {
    const manifest = t.validate({ uiEntry: "entry.js" });
    assert.equal(manifest.name, "moonrake");
    assert.ok(manifest.capabilities?.includes("jobs:run"));
    assert.deepEqual(
      manifest.panels
        .filter((p) => p.componentTypes.includes("database"))
        .map((p) => p.id),
      ["database-sql-console", "database-tables"],
    );
    assert.deepEqual(
      manifest.actions
        .filter((a) => a.id.startsWith("database-"))
        .map((a) => a.id),
      [
        "database-sql-query",
        "database-sql-execute",
        "database-tables-list",
        "database-tables-browse",
        "database-backups-create",
        "database-backups-list",
      ],
    );
  });

  it("renders workload tuning args, probes, volumes, and DATABASE_URL outputs", () => {
    const db = t
      .component("database", {
        version: "16",
        database: "orders",
        username: "appuser",
        maxConnections: 250,
        sharedBuffers: "512MB",
        storageSize: "50Gi",
      })
      .with({
        project: "acme",
        environment: "prod",
        namespace: "acme-prod",
        component: "orders-db",
      });

    const password = db.secrets["password"];
    assert.ok(password && password.length === 32);
    assert.equal(db.workload.kind, "stateful");
    assert.equal(db.workload.image, "postgres:16-alpine");
    assert.deepEqual(db.workload.args, [
      "postgres",
      "-c",
      "max_connections=250",
      "-c",
      "shared_buffers=512MB",
    ]);
    assert.equal(db.workload.env["POSTGRES_DB"], "orders");
    assert.equal(db.workload.env["POSTGRES_USER"], "appuser");
    assert.equal(db.workload.env["POSTGRES_PASSWORD"], password);
    assert.equal(db.workload.env["PGDATA"], "/var/lib/postgresql/data/pgdata");
    assert.equal(db.workload.volumes.length, 1);
    assert.equal(db.workload.volumes[0]?.size, "50Gi");
    assert.deepEqual(db.workload.probes.readiness?.exec, [
      "pg_isready",
      "-U",
      "appuser",
      "-d",
      "orders",
    ]);

    assert.equal(db.outputs.PGHOST, "orders-db.acme-prod.svc");
    assert.equal(db.outputs.PGPORT, "5432");
    assert.equal(db.outputs.PGDATABASE, "orders");
    assert.equal(db.outputs.PGUSER, "appuser");
    assert.equal(db.outputs.PGPASSWORD, password);
    assert.equal(
      db.outputs.DATABASE_URL,
      `postgresql://appuser:${password}@orders-db.acme-prod.svc:5432/orders`,
    );

    // Verify CloudNativePG option exposes its own HA settings schema & K8s outputs
    const manifest = t.validate({ uiEntry: "entry.js" });
    const dbType = manifest.componentTypes.find((c) => c.id === "database");
    assert.ok(dbType !== undefined);
    assert.deepEqual(
      dbType.provisions?.map((p) => p.id),
      ["cnpg", "core"],
    );
    const cnpgProv = dbType.provisions?.[0];
    assert.equal(cnpgProv?.runtime, "kubernetes");
    assert.ok(cnpgProv?.settingsSchema?.properties["instances"] !== undefined);
    assert.deepEqual(cnpgProv?.settingsSchema?.properties["version"]?.enum, [
      "16",
      "17",
    ]);
  });

  it("enforces role-based panel visibility and RBAC action permissions", async () => {
    const db = t.component("database").with({
      project: "acme",
      environment: "prod",
      component: "orders-db",
    });

    const viewer = db.with({ role: "viewer" });
    assert.deepEqual(viewer.visiblePanels(), [
      "database-sql-console",
      "database-tables",
    ]);
    assert.deepEqual(
      (await viewer.actions.database.backups.list()).backups,
      [],
    );
    await assert.rejects(
      () => viewer.actions.database.backups.create({ format: "custom" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => viewer.actions.database.sql.execute({ sql: "SELECT 1" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const deployer = db.with({ role: "deployer" });
    const job = await deployer.actions.database.backups.create({
      format: "custom",
    });
    assert.equal(job.format, "custom");
    await assert.rejects(
      () => deployer.actions.database.sql.execute({ sql: "SELECT 1" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const none = db.with({ role: "none" });
    assert.deepEqual(none.visiblePanels(), []);
    await assert.rejects(
      () => none.actions.database.backups.list(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    assert.deepEqual(
      db.with({ allow: ["database.sql.query"] }).visiblePanels(),
      ["database-sql-console"],
    );
    assert.deepEqual(
      db.with({ allow: ["database.tables.list"] }).visiblePanels(),
      ["database-tables"],
    );
    assert.deepEqual(
      db.with({ allow: ["database.backups.list"] }).visiblePanels(),
      [],
    );
  });

  it("creates and lists pg_dump backup jobs via ctx.platform.jobs", async () => {
    const db = t
      .component("database", { version: "16", database: "orders" })
      .with({
        project: "acme",
        environment: "prod",
        namespace: "acme-prod",
        component: "orders-db",
        platform: {
          jobs: [
            {
              name: "backup-existing",
              jobName: "orders-db-backup-existing",
              phase: "Succeeded",
              labels: { format: "custom" },
              createdAt: "2026-04-01T10:00:00.000Z",
              startedAt: "2026-04-01T10:00:02.000Z",
              completedAt: "2026-04-01T10:00:15.000Z",
              active: 0,
              succeeded: 1,
              failed: 0,
            },
          ],
        },
      });

    const before = await db.actions.database.backups.list();
    assert.equal(before.backups.length, 1);
    assert.equal(before.backups[0]?.jobName, "orders-db-backup-existing");
    assert.equal(before.backups[0]?.status, "succeeded");
    assert.equal(before.backups[0]?.format, "custom");

    const created = await db.actions.database.backups.create({
      format: "plain",
      label: "pre-release",
    });
    assert.equal(created.namespace, "acme-prod");
    assert.equal(created.format, "plain");
    assert.equal(created.status, "pending");

    const ranJobs = db.platform.getRanJobs();
    assert.equal(ranJobs.length, 1);
    const jobSpec = ranJobs[0];
    assert.ok(jobSpec);
    assert.equal(jobSpec.image, "postgres:16-alpine");
    assert.equal(jobSpec.command?.[0], "sh");
    assert.equal(jobSpec.command?.[1], "-c");
    assert.ok(jobSpec.command?.[2]?.includes("pg_dump -Fp"));
    assert.deepEqual(jobSpec.env, {
      PGHOST: "orders-db.acme-prod.svc",
      PGPORT: "5432",
      PGDATABASE: "orders",
      PGUSER: "postgres",
    });
    assert.deepEqual(jobSpec.secretEnv, {
      PGPASSWORD: "outputs:PGPASSWORD",
    });
    assert.deepEqual(jobSpec.labels, {
      format: "plain",
      label: "pre-release",
    });

    const after = await db.actions.database.backups.list();
    assert.equal(after.backups.length, 2);
    assert.equal(after.backups[0]?.jobName, created.jobName);
    assert.equal(after.backups[0]?.format, "plain");
    assert.equal(after.backups[1]?.jobName, "orders-db-backup-existing");
  });

  it("validates action inputs and maps HTTP status errors via PluginError.fromError", async () => {
    const db = t.component("database").with({ component: "orders-db" });

    await assert.rejects(
      () => db.actions.database.sql.query({ sql: "   " }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );

    await assert.rejects(
      () => db.actions.database.sql.execute({ sql: "\n\t" }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );

    await assert.rejects(
      () => db.actions.database.sql.query({ sql: "" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => db.actions.database.tables.browse({ table: "orders", limit: 0 }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    const statusMappings: readonly (readonly [number, PluginErrorCode])[] = [
      [400, "BAD_REQUEST"],
      [401, "UNAUTHORIZED"],
      [403, "FORBIDDEN"],
      [404, "NOT_FOUND"],
      [409, "CONFLICT"],
      [503, "UNAVAILABLE"],
    ];

    for (const [httpStatus, expectedCode] of statusMappings) {
      const mapped = PluginError.fromError({
        status: httpStatus,
        message: `platform error ${httpStatus}`,
      });
      assert.equal(mapped.code, expectedCode);
      assert.ok(mapped.message.includes(`platform error ${httpStatus}`));
    }
  });

  it("sets connection and query timeouts in resolvePgConfig for both URL and discrete configs", () => {
    const urlConfig = resolvePgConfig({
      serviceHost: "orders-db.acme-prod.svc",
      settings: { database: "orders", username: "appuser" },
      outputs: {
        DATABASE_URL:
          "postgresql://appuser:secret@orders-db.acme-prod.svc:5432/orders",
      },
    });
    assert.deepEqual(urlConfig, {
      connectionString:
        "postgresql://appuser:secret@orders-db.acme-prod.svc:5432/orders",
      connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
      query_timeout: PG_QUERY_TIMEOUT_MS,
    });

    const discreteConfig = resolvePgConfig({
      serviceHost: "orders-db.acme-prod.svc",
      settings: { database: "orders", username: "appuser" },
      outputs: {
        DATABASE_URL: "   ",
        PGHOST: "db.internal",
        PGPORT: "5433",
        PGDATABASE: "custom_db",
        PGUSER: "custom_user",
        PGPASSWORD: "pw",
      },
    });
    assert.deepEqual(discreteConfig, {
      host: "db.internal",
      port: 5433,
      database: "custom_db",
      user: "custom_user",
      password: "pw",
      connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
      query_timeout: PG_QUERY_TIMEOUT_MS,
    });
  });

  it("attaches an error listener to pg.Client and propagates connection errors cleanly", async () => {
    class FakePgClient extends EventEmitter implements PgClientLike {
      connectCalls = 0;
      endCalls = 0;

      async connect(): Promise<void> {
        this.connectCalls += 1;
      }

      async end(): Promise<void> {
        this.endCalls += 1;
      }
    }

    const controller = new AbortController();
    const seenConfigs: ClientConfig[] = [];
    let activeClient: FakePgClient | undefined;

    const withPg = createWithPg({
      config: {
        host: "127.0.0.1",
        connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
        query_timeout: PG_QUERY_TIMEOUT_MS,
      },
      signal: controller.signal,
      createClient: (cfg) => {
        seenConfigs.push(cfg);
        activeClient = new FakePgClient();
        return activeClient;
      },
    });

    const firstDisconnect = new Error(
      "terminating connection due to admin command",
    );
    const secondDisconnect = new Error("socket closed");

    await assert.rejects(
      () =>
        withPg(async (client) => {
          assert.equal(getEventListeners(client, "error").length, 1);
          assert.equal(getEventListeners(controller.signal, "abort").length, 1);
          // Emitting "error" must not throw as an unhandled EventEmitter error.
          client.emit("error", firstDisconnect);
          client.emit("error", secondDisconnect);
          throw new Error("Connection terminated unexpectedly");
        }),
      (err: unknown) => err === firstDisconnect,
    );

    assert.equal(seenConfigs.length, 1);
    assert.equal(activeClient?.connectCalls, 1);
    assert.equal(activeClient?.endCalls, 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);

    // Late async socket error emitted after completion must still be caught safely.
    assert.doesNotThrow(() => {
      activeClient?.emit("error", new Error("late ECONNRESET"));
    });
  });

  it("fails immediately on pre-aborted signal without constructing or connecting a client", async () => {
    const controller = new AbortController();
    controller.abort();

    let createCalls = 0;
    const withPg = createWithPg({
      config: { host: "127.0.0.1" },
      signal: controller.signal,
      createClient: () => {
        createCalls += 1;
        throw new Error("should not be called");
      },
    });

    let fnCalled = false;
    await assert.rejects(
      () =>
        withPg(async () => {
          fnCalled = true;
          return "ok";
        }),
      (err: unknown) =>
        err instanceof PluginError &&
        err.code === "UNAVAILABLE" &&
        err.message === "Request aborted",
    );

    assert.equal(createCalls, 0);
    assert.equal(fnCalled, false);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

  it("ends the client once and cleans up abort listener on mid-flight abort", async () => {
    let rejectQuery: ((err: Error) => void) | undefined;

    class HangingPgClient extends EventEmitter implements PgClientLike {
      connectCalls = 0;
      endCalls = 0;

      async connect(): Promise<void> {
        this.connectCalls += 1;
      }

      async end(): Promise<void> {
        this.endCalls += 1;
        rejectQuery?.(new Error("Connection terminated"));
      }
    }

    const controller = new AbortController();
    let clientRef: HangingPgClient | undefined;

    const withPg = createWithPg({
      config: { host: "127.0.0.1" },
      signal: controller.signal,
      createClient: () => {
        clientRef = new HangingPgClient();
        return clientRef;
      },
    });

    const queryPromise = withPg(async () => {
      return await new Promise<string>((_resolve, reject) => {
        rejectQuery = reject;
        assert.equal(getEventListeners(controller.signal, "abort").length, 1);
        controller.abort();
      });
    });

    await assert.rejects(
      () => queryPromise,
      (err: unknown) =>
        err instanceof Error && err.message === "Connection terminated",
    );

    assert.equal(clientRef?.connectCalls, 1);
    assert.equal(clientRef?.endCalls, 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

  it("aborts cleanly if signal aborts while connect() is in flight", async () => {
    const controller = new AbortController();
    let endCalls = 0;

    class SlowConnectClient extends EventEmitter implements PgClientLike {
      async connect(): Promise<void> {
        controller.abort();
      }

      async end(): Promise<void> {
        endCalls += 1;
      }
    }

    const withPg = createWithPg({
      config: { host: "127.0.0.1" },
      signal: controller.signal,
      createClient: () => new SlowConnectClient(),
    });

    let fnCalled = false;
    await assert.rejects(
      () =>
        withPg(async () => {
          fnCalled = true;
          return "should not run";
        }),
      (err: unknown) =>
        err instanceof PluginError &&
        err.code === "UNAVAILABLE" &&
        err.message === "Request aborted",
    );

    assert.equal(fnCalled, false);
    assert.equal(endCalls, 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

  it("handles single and multi-statement QueryResult responses in executeSql", async () => {
    const field = (name: string): FieldDef => ({
      name,
      tableID: 0,
      columnID: 0,
      dataTypeID: 25,
      dataTypeSize: -1,
      dataTypeModifier: -1,
      format: "text",
    });

    const singleResult: QueryResult<Record<string, unknown>> = {
      command: "INSERT",
      rowCount: 2,
      oid: 0,
      fields: [field("id"), field("name")],
      rows: [
        { id: 1, name: "alpha" },
        { id: 2, name: "beta" },
      ],
    };

    const executedStatements: string[] = [];
    const singleClient: SqlQueryClient = {
      async query(sql) {
        executedStatements.push(sql);
        return singleResult;
      },
    };

    const single = await executeSql({
      client: singleClient,
      sql: "  INSERT INTO items (name) VALUES ('alpha'), ('beta') RETURNING id, name  ",
    });
    assert.deepEqual(executedStatements, [
      "INSERT INTO items (name) VALUES ('alpha'), ('beta') RETURNING id, name",
    ]);
    assert.deepEqual(single.columns, ["id", "name"]);
    assert.deepEqual(single.rows, [
      { id: 1, name: "alpha" },
      { id: 2, name: "beta" },
    ]);
    assert.equal(single.rowCount, 2);
    assert.equal(single.command, "INSERT");
    assert.ok(single.durationMs >= 0);

    // Multi-statement script: pg resolves to QueryResult[] at runtime.
    const multiResults: QueryResult<Record<string, unknown>>[] = [
      {
        command: "CREATE",
        rowCount: null,
        oid: 0,
        fields: [],
        rows: [],
      },
      {
        command: "INSERT",
        rowCount: 2,
        oid: 0,
        fields: [],
        rows: [],
      },
      {
        command: "SELECT",
        rowCount: 2,
        oid: 0,
        fields: [field("id"), field("total")],
        rows: [
          { id: 1, total: 100 },
          { id: 2, total: 250 },
        ],
      },
    ];

    const multiClient: SqlQueryClient = {
      async query() {
        return multiResults;
      },
    };

    const multi = await executeSql({
      client: multiClient,
      sql: "CREATE TABLE t (id INT); INSERT INTO t VALUES (1), (2); SELECT id, total FROM t;",
    });
    assert.deepEqual(multi.columns, ["id", "total"]);
    assert.deepEqual(multi.rows, [
      { id: 1, total: 100 },
      { id: 2, total: 250 },
    ]);
    assert.equal(multi.rowCount, 2);
    assert.equal(multi.command, "SELECT");
    assert.ok(multi.durationMs >= 0);

    // Multi-statement script ending in DDL with rowCount: null and empty fields/rows.
    const ddlMultiClient: SqlQueryClient = {
      async query() {
        return [
          { command: "INSERT", rowCount: 3, fields: [], rows: [] },
          { command: "ANALYZE", rowCount: null, fields: [], rows: [] },
        ];
      },
    };
    const ddlMulti = await executeSql({
      client: ddlMultiClient,
      sql: "INSERT INTO t VALUES (3); ANALYZE t;",
    });
    assert.deepEqual(ddlMulti.columns, []);
    assert.deepEqual(ddlMulti.rows, []);
    assert.equal(ddlMulti.rowCount, 0);
    assert.equal(ddlMulti.command, "ANALYZE");

    // Empty QueryResult[] array.
    const emptyClient: SqlQueryClient = {
      async query() {
        return [];
      },
    };
    const empty = await executeSql({
      client: emptyClient,
      sql: "SELECT 1",
    });
    assert.deepEqual(empty.columns, []);
    assert.deepEqual(empty.rows, []);
    assert.equal(empty.rowCount, 0);
    assert.equal(empty.command, "");
  });

  it("handles rowCount null fallback and defensive missing fields/rows in normalizeQueryResult", () => {
    const nullRowCount = normalizeQueryResult({
      command: "SELECT",
      rowCount: null,
      fields: [{ name: "v" }],
      rows: [{ v: 1 }, { v: 2 }, { v: 3 }],
    });
    assert.deepEqual(nullRowCount, {
      columns: ["v"],
      rows: [{ v: 1 }, { v: 2 }, { v: 3 }],
      rowCount: 3,
      command: "SELECT",
    });

    const zeroRowCount = normalizeQueryResult({
      command: "DELETE",
      rowCount: 0,
      fields: [],
      rows: [],
    });
    assert.deepEqual(zeroRowCount, {
      columns: [],
      rows: [],
      rowCount: 0,
      command: "DELETE",
    });

    const affectedWithoutRows = normalizeQueryResult({
      command: "UPDATE",
      rowCount: 4,
      fields: [],
      rows: [],
    });
    assert.deepEqual(affectedWithoutRows, {
      columns: [],
      rows: [],
      rowCount: 4,
      command: "UPDATE",
    });

    const sparse: PgQueryResultLike = {};
    assert.deepEqual(normalizeQueryResult(sparse), {
      columns: [],
      rows: [],
      rowCount: 0,
      command: "",
    });
  });

  it("handles multi-statement QueryResult arrays, truncation, and rollback in runSqlQuery", async () => {
    const queries: string[] = [];
    const client: SqlQueryClient = {
      async query(sql) {
        queries.push(sql);
        if (sql === "BEGIN TRANSACTION READ ONLY" || sql === "COMMIT") {
          return {
            command: sql.split(" ")[0],
            rowCount: null,
            fields: [],
            rows: [],
          };
        }
        return [
          { command: "SET", rowCount: null, fields: [], rows: [] },
          {
            command: "SELECT",
            rowCount: null,
            fields: [{ name: "id" }],
            rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
          },
        ];
      },
    };

    const res = await runSqlQuery({
      client,
      sql: "SET LOCAL statement_timeout = '5s'; SELECT id FROM items;",
      readOnly: true,
      maxRows: 2,
    });

    assert.deepEqual(queries, [
      "BEGIN TRANSACTION READ ONLY",
      "SET LOCAL statement_timeout = '5s'; SELECT id FROM items;",
      "COMMIT",
    ]);
    assert.deepEqual(res.columns, ["id"]);
    assert.deepEqual(res.rows, [{ id: 1 }, { id: 2 }]);
    assert.equal(res.rowCount, 3);
    assert.equal(res.command, "SELECT");
    assert.equal(res.truncated, true);
    assert.ok(res.durationMs >= 0);

    const emptyClient: SqlQueryClient = {
      async query() {
        return [];
      },
    };
    const empty = await runSqlQuery({
      client: emptyClient,
      sql: "SELECT 1",
      readOnly: false,
      maxRows: 10,
    });
    assert.deepEqual(empty.columns, []);
    assert.deepEqual(empty.rows, []);
    assert.equal(empty.rowCount, 0);
    assert.equal(empty.command, "");
    assert.equal(empty.truncated, false);

    const rollbackQueries: string[] = [];
    const failingClient: SqlQueryClient = {
      async query(sql) {
        rollbackQueries.push(sql);
        if (sql === "SELECT fail()") {
          throw new Error("syntax error");
        }
        return { command: "", rowCount: null, fields: [], rows: [] };
      },
    };
    await assert.rejects(
      () =>
        runSqlQuery({
          client: failingClient,
          sql: "SELECT fail()",
          readOnly: true,
          maxRows: 10,
        }),
      (err: unknown) => err instanceof Error && err.message === "syntax error",
    );
    assert.deepEqual(rollbackQueries, [
      "BEGIN TRANSACTION READ ONLY",
      "SELECT fail()",
      "ROLLBACK",
    ]);
  });
});
