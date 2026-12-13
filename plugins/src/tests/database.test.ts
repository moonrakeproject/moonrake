import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { describe, it } from "node:test";
import {
  ActionValidationError,
  PluginError,
  type PluginErrorCode,
} from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import type { ClientConfig } from "pg";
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
});
