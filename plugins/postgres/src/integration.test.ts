import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMemoryPlatform,
  createTestServer,
  type TestActionContextOverrides,
} from "@moonrake/plugin/test";
import { GenericContainer, Wait } from "testcontainers";
import { plugin } from "./plugin.ts";

interface BuildPgContextArgs {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly username: string;
  readonly password: string;
  readonly version: string;
  readonly namespace?: string;
  readonly component?: string;
}

function buildPgContext(args: BuildPgContextArgs): TestActionContextOverrides {
  const portStr = String(args.port);
  return {
    project: "acme",
    environment: "integration",
    namespace: args.namespace ?? "acme-integration",
    component: args.component ?? "orders-db",
    componentType: "postgres",
    actor: { user: "ci@acme.io", groups: ["deployers", "editors"] },
    settings: {
      version: args.version,
      database: args.database,
      username: args.username,
      storageSize: "10Gi",
      maxConnections: 100,
      sharedBuffers: "128MB",
      cpu: "500m",
      memory: "512Mi",
    },
    variables: {},
    outputs: {
      PGHOST: args.host,
      PGPORT: portStr,
      PGDATABASE: args.database,
      PGUSER: args.username,
      PGPASSWORD: args.password,
      DATABASE_URL: `postgresql://${encodeURIComponent(args.username)}:${encodeURIComponent(args.password)}@${args.host}:${portStr}/${args.database}`,
    },
  };
}

describe("@moonrake/plugin-postgres integration", () => {
  it("runs SQL execute, tables list/browse, read-only SQL query, and platform backup jobs against real PostgreSQL 16", async () => {
    const dbUser = "testuser";
    const dbPassword = "testpassword";
    const dbName = "testdb";

    const container = await new GenericContainer("postgres:16-alpine")
      .withEnvironment({
        POSTGRES_USER: dbUser,
        POSTGRES_PASSWORD: dbPassword,
        POSTGRES_DB: dbName,
      })
      .withExposedPorts(5432)
      .withWaitStrategy(
        Wait.forAll([
          Wait.forListeningPorts(),
          Wait.forLogMessage(
            "database system is ready to accept connections",
            2,
          ),
        ]),
      )
      .withStartupTimeout(120_000)
      .start();

    try {
      const host = container.getHost();
      const port = container.getMappedPort(5432);
      const platform = createMemoryPlatform();

      const testServer = await createTestServer(plugin, {
        token: "pg-integration-token",
        platform,
        context: buildPgContext({
          host,
          port,
          database: dbName,
          username: dbUser,
          password: dbPassword,
          version: "16",
        }),
      });

      try {
        // 1. sql.execute: DDL + seed rows + ANALYZE for accurate pg_class.reltuples
        const createRes = await testServer.caller.sql.execute({
          sql: "CREATE TABLE items (id SERIAL PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL)",
        });
        assert.equal(createRes.command, "CREATE");

        const insertRes = await testServer.caller.sql.execute({
          sql: "INSERT INTO items (name, price) VALUES ('Widget', 100), ('Gadget', 250), ('Doohickey', 50)",
        });
        assert.equal(insertRes.command, "INSERT");
        assert.equal(insertRes.rowCount, 3);

        await testServer.caller.sql.execute({
          sql: "ANALYZE items",
        });

        // 2. tables.list: verify public.items metadata, columns, indexes, and row estimate
        const listed = await testServer.caller.tables.list({
          schema: "public",
        });
        const publicSchema = listed.schemas.find((s) => s.name === "public");
        assert.ok(publicSchema, "expected public schema in tables.list");

        const itemsTable = publicSchema.tables.find((t) => t.name === "items");
        assert.ok(itemsTable, "expected items table in public schema");
        assert.equal(itemsTable.type, "BASE TABLE");
        assert.equal(itemsTable.estimatedRows, 3);
        assert.deepEqual(
          itemsTable.columns.map((c) => ({
            name: c.name,
            dataType: c.dataType,
            nullable: c.nullable,
            ordinalPosition: c.ordinalPosition,
          })),
          [
            {
              name: "id",
              dataType: "integer",
              nullable: false,
              ordinalPosition: 1,
            },
            {
              name: "name",
              dataType: "text",
              nullable: false,
              ordinalPosition: 2,
            },
            {
              name: "price",
              dataType: "integer",
              nullable: false,
              ordinalPosition: 3,
            },
          ],
        );
        const pkIndex = itemsTable.indexes.find(
          (idx) => idx.name === "items_pkey",
        );
        assert.ok(pkIndex, "expected items_pkey index");
        assert.equal(pkIndex.unique, true);

        // 3. tables.browse: verify paginated rows and totalRows
        const page1 = await testServer.caller.tables.browse({
          schema: "public",
          table: "items",
          limit: 2,
          offset: 0,
          orderBy: "id",
          orderDirection: "asc",
        });
        assert.equal(page1.schema, "public");
        assert.equal(page1.table, "items");
        assert.deepEqual(page1.columns, ["id", "name", "price"]);
        assert.equal(page1.totalRows, 3);
        assert.equal(page1.limit, 2);
        assert.equal(page1.offset, 0);
        assert.deepEqual(page1.rows, [
          { id: 1, name: "Widget", price: 100 },
          { id: 2, name: "Gadget", price: 250 },
        ]);

        const page2 = await testServer.caller.tables.browse({
          schema: "public",
          table: "items",
          limit: 2,
          offset: 2,
          orderBy: "id",
          orderDirection: "asc",
        });
        assert.equal(page2.totalRows, 3);
        assert.deepEqual(page2.rows, [{ id: 3, name: "Doohickey", price: 50 }]);

        // 4. sql.query: SELECT returns rows and maxRows truncates properly
        const selectAll = await testServer.caller.sql.query({
          sql: "SELECT id, name, price FROM items ORDER BY id ASC",
        });
        assert.deepEqual(selectAll.columns, ["id", "name", "price"]);
        assert.equal(selectAll.rowCount, 3);
        assert.equal(selectAll.command, "SELECT");
        assert.equal(selectAll.truncated, false);
        assert.deepEqual(selectAll.rows, [
          { id: 1, name: "Widget", price: 100 },
          { id: 2, name: "Gadget", price: 250 },
          { id: 3, name: "Doohickey", price: 50 },
        ]);

        const selectTruncated = await testServer.caller.sql.query({
          sql: "SELECT id, name, price FROM items ORDER BY id ASC",
          maxRows: 2,
        });
        assert.equal(selectTruncated.truncated, true);
        assert.equal(selectTruncated.rowCount, 3);
        assert.equal(selectTruncated.rows.length, 2);

        // 5. sql.query read-only enforcement: real Postgres rejects INSERT in READ ONLY tx
        await assert.rejects(
          () =>
            testServer.caller.sql.query({
              sql: "INSERT INTO items (name, price) VALUES ('Blocked', 999)",
            }),
          (err: unknown) =>
            err instanceof Error &&
            err.message.toLowerCase().includes("read-only transaction"),
        );

        const verifyCount = await testServer.caller.sql.query({
          sql: "SELECT COUNT(*)::int AS count FROM items",
        });
        assert.deepEqual(verifyCount.rows, [{ count: 3 }]);

        // 6. backups.create & backups.list via ctx.platform.jobs
        const initialList = await testServer.caller.backups.list();
        assert.deepEqual(initialList.backups, []);

        const created = await testServer.caller.backups.create({
          format: "custom",
          label: "integ",
        });
        assert.equal(created.namespace, "acme-integration");
        assert.equal(created.format, "custom");
        assert.equal(created.status, "pending");
        assert.ok(created.jobName.length > 0);

        const afterCreateList = await testServer.caller.backups.list();
        assert.equal(afterCreateList.backups.length, 1);
        assert.equal(afterCreateList.backups[0]?.jobName, created.jobName);
        assert.equal(afterCreateList.backups[0]?.format, "custom");

        const ranJobs = platform.getRanJobs();
        assert.equal(ranJobs.length, 1);
        assert.equal(ranJobs[0]?.image, "postgres:16-alpine");
        assert.deepEqual(ranJobs[0]?.secretEnv, { PGPASSWORD: "password" });
        assert.deepEqual(ranJobs[0]?.labels, {
          format: "custom",
          label: "integ",
        });
      } finally {
        await testServer.close();
      }
    } finally {
      await container.stop();
    }
  });
});
