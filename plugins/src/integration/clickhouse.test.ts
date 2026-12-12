import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

describe("@moonrake/plugins (clickhouse) integration", () => {
  const t = testPlugin(plugin);

  it("runs sql.execute, read-only sql.query, tables.sizes, and auth errors against live ClickHouse", async () => {
    const database = "analytics";
    await using instance = await t
      .component("clickhouse", { database, username: "analytics" })
      .start({ startupTimeoutMs: 120_000 });

    // Sanity check the live container HTTP endpoint directly
    const pingRes = await fetch(`${instance.outputs.CLICKHOUSE_HTTP_URL}/ping`);
    assert.equal(pingRes.status, 200);

    // 1. clickhouse.sql.execute: create MergeTree table
    const createResult = await instance.actions.clickhouse.sql.execute({
      sql: `
        CREATE TABLE events (
          id UInt32,
          event_name String,
          amount Float64
        ) ENGINE = MergeTree()
        ORDER BY id
      `,
    });
    assert.equal(createResult.rowCount, 0);

    // 2. clickhouse.sql.execute: insert rows
    const insertResult = await instance.actions.clickhouse.sql.execute({
      sql: `
        INSERT INTO events (id, event_name, amount) VALUES
          (1, 'signup', 0),
          (2, 'upgrade', 49.5),
          (3, 'renewal', 99.0)
      `,
    });
    assert.equal(insertResult.rowCount, 0);

    // 3. clickhouse.sql.query: read rows back with exact order and values
    const selectResult = await instance.actions.clickhouse.sql.query({
      sql: "SELECT id, event_name, amount FROM events ORDER BY id",
      limit: 10,
    });
    assert.equal(selectResult.rowCount, 3);
    assert.deepEqual(
      selectResult.columns.map((col) => col.name),
      ["id", "event_name", "amount"],
    );
    assert.deepEqual(selectResult.rows, [
      { id: 1, event_name: "signup", amount: 0 },
      { id: 2, event_name: "upgrade", amount: 49.5 },
      { id: 3, event_name: "renewal", amount: 99 },
    ]);
    assert.ok(selectResult.statistics.rows_read >= 3);

    // 4. clickhouse.sql.query: attempting a mutating INSERT via read-only query MUST be rejected
    await assert.rejects(
      () =>
        instance.actions.clickhouse.sql.query({
          sql: "INSERT INTO events (id, event_name, amount) VALUES (4, 'blocked', 1.0)",
        }),
      (err: unknown) =>
        err instanceof PluginError &&
        err.code === "FORBIDDEN" &&
        /readonly|Cannot execute query/i.test(err.message),
    );

    const verifyCount = await instance.actions.clickhouse.sql.query({
      sql: "SELECT count() AS cnt FROM events",
    });
    assert.equal(verifyCount.rowCount, 1);
    assert.equal(Number(verifyCount.rows[0]?.["cnt"]), 3);

    // 5. clickhouse.tables.sizes: verify events appears with real row count & byte size
    const sizes = await instance.actions.clickhouse.tables.sizes({ database });
    const eventsTable = sizes.tables.find(
      (tbl) => tbl.database === database && tbl.table === "events",
    );
    assert.ok(
      eventsTable !== undefined,
      `Expected 'events' in tableSizes result: ${JSON.stringify(sizes.tables)}`,
    );
    assert.equal(eventsTable.rows, 3);
    assert.ok(
      eventsTable.bytes_on_disk > 0,
      `Expected bytes_on_disk > 0, got ${eventsTable.bytes_on_disk}`,
    );
    assert.ok(
      eventsTable.data_uncompressed_bytes > 0,
      `Expected data_uncompressed_bytes > 0, got ${eventsTable.data_uncompressed_bytes}`,
    );
    assert.ok(eventsTable.parts_count >= 1);
    assert.ok(sizes.totalRows >= 3);
    assert.ok(sizes.totalBytesOnDisk >= eventsTable.bytes_on_disk);

    // 6. Invalid password maps to PluginError("UNAUTHORIZED")
    const badAuth = instance.with({
      outputs: { CLICKHOUSE_PASSWORD: "definitely-wrong-password" },
    });
    await assert.rejects(
      () => badAuth.actions.clickhouse.sql.query({ sql: "SELECT 1" }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "UNAUTHORIZED",
    );
  });
});
