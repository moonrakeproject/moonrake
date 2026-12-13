import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

describe("@moonrake/plugins (database) integration", () => {
  const t = testPlugin(plugin);

  it("runs SQL execute, tables list/browse, read-only SQL query, backup jobs, and auth errors against real PostgreSQL 16", async () => {
    await using db = await t
      .component("database", {
        version: "16",
        database: "testdb",
        username: "testuser",
      })
      .with({
        project: "acme",
        environment: "integration",
        namespace: "acme-integration",
        component: "orders-db",
        actor: { user: "ci@acme.io", groups: ["deployers", "editors"] },
      })
      .start({ startupTimeoutMs: 120_000 });

    // 1. database.sql.execute: DDL + seed rows + ANALYZE for accurate pg_class.reltuples
    const createRes = await db.actions.database.sql.execute({
      sql: "CREATE TABLE items (id SERIAL PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL)",
    });
    assert.equal(createRes.command, "CREATE");

    const insertRes = await db.actions.database.sql.execute({
      sql: "INSERT INTO items (name, price) VALUES ('Widget', 100), ('Gadget', 250), ('Doohickey', 50)",
    });
    assert.equal(insertRes.command, "INSERT");
    assert.equal(insertRes.rowCount, 3);

    await db.actions.database.sql.execute({
      sql: "ANALYZE items",
    });

    // 2. database.tables.list: verify public.items metadata, columns, indexes, and row estimate
    const listed = await db.actions.database.tables.list({
      schema: "public",
    });
    const publicSchema = listed.schemas.find((s) => s.name === "public");
    assert.ok(publicSchema, "expected public schema in tables.list");

    const itemsTable = publicSchema.tables.find((tbl) => tbl.name === "items");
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
    const pkIndex = itemsTable.indexes.find((idx) => idx.name === "items_pkey");
    assert.ok(pkIndex, "expected items_pkey index");
    assert.equal(pkIndex.unique, true);

    // 3. database.tables.browse: verify paginated rows and totalRows
    const page1 = await db.actions.database.tables.browse({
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

    const page2 = await db.actions.database.tables.browse({
      schema: "public",
      table: "items",
      limit: 2,
      offset: 2,
      orderBy: "id",
      orderDirection: "asc",
    });
    assert.equal(page2.totalRows, 3);
    assert.deepEqual(page2.rows, [{ id: 3, name: "Doohickey", price: 50 }]);

    // 4. database.sql.query: SELECT returns rows and maxRows truncates properly
    const selectAll = await db.actions.database.sql.query({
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

    const selectTruncated = await db.actions.database.sql.query({
      sql: "SELECT id, name, price FROM items ORDER BY id ASC",
      maxRows: 2,
    });
    assert.equal(selectTruncated.truncated, true);
    assert.equal(selectTruncated.rowCount, 3);
    assert.equal(selectTruncated.rows.length, 2);

    // 5. database.sql.query read-only enforcement: real Postgres rejects INSERT in READ ONLY tx
    await assert.rejects(
      () =>
        db.actions.database.sql.query({
          sql: "INSERT INTO items (name, price) VALUES ('Blocked', 999)",
        }),
      (err: unknown) =>
        err instanceof PluginError &&
        err.message.toLowerCase().includes("read-only transaction"),
    );

    const verifyCount = await db.actions.database.sql.query({
      sql: "SELECT COUNT(*)::int AS count FROM items",
    });
    assert.deepEqual(verifyCount.rows, [{ count: 3 }]);

    // 6. database.backups.create & database.backups.list via ctx.platform.jobs
    const initialList = await db.actions.database.backups.list();
    assert.deepEqual(initialList.backups, []);

    const created = await db.actions.database.backups.create({
      format: "custom",
      label: "integ",
    });
    assert.equal(created.namespace, "acme-integration");
    assert.equal(created.format, "custom");
    assert.equal(created.status, "pending");
    assert.ok(created.jobName.length > 0);

    const afterCreateList = await db.actions.database.backups.list();
    assert.equal(afterCreateList.backups.length, 1);
    assert.equal(afterCreateList.backups[0]?.jobName, created.jobName);
    assert.equal(afterCreateList.backups[0]?.format, "custom");

    const ranJobs = db.platform.getRanJobs();
    assert.equal(ranJobs.length, 1);
    assert.equal(ranJobs[0]?.image, "postgres:16-alpine");
    assert.deepEqual(ranJobs[0]?.secretEnv, {
      PGPASSWORD: "outputs:PGPASSWORD",
    });
    assert.deepEqual(ranJobs[0]?.labels, {
      format: "custom",
      label: "integ",
    });

    // 7. Wrong credentials map to PluginError("UNAUTHORIZED") over ConnectRPC
    const badAuth = db.with({
      outputs: {
        DATABASE_URL: "",
        PGPASSWORD: "definitely-wrong-password",
      },
    });
    await assert.rejects(
      () => badAuth.actions.database.sql.query({ sql: "SELECT 1" }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "UNAUTHORIZED",
    );
  });
});
