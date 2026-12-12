import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestServer } from "@moonrake/plugin/test";
import { GenericContainer, Wait } from "testcontainers";
import { plugin } from "./plugin.ts";

const CLICKHOUSE_IMAGE = "clickhouse/clickhouse-server:24.8-alpine";
const CLICKHOUSE_PORT = 8123;
const CLICKHOUSE_USER = "analytics";
const CLICKHOUSE_PASSWORD = "ch-integration-secret";
const CLICKHOUSE_DB = "analytics";

describe("clickhouse plugin integration (testcontainers)", () => {
  it("runs sql.execute, read-only sql.query, and tables.sizes over ConnectRPC against live ClickHouse", async () => {
    const container = await new GenericContainer(CLICKHOUSE_IMAGE)
      .withEnvironment({
        CLICKHOUSE_USER,
        CLICKHOUSE_PASSWORD,
        CLICKHOUSE_DB,
        CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT: "1",
      })
      .withExposedPorts(CLICKHOUSE_PORT)
      .withWaitStrategy(
        Wait.forHttp("/ping", CLICKHOUSE_PORT).forStatusCode(200),
      )
      .withStartupTimeout(120_000)
      .start();

    const host = container.getHost();
    const port = container.getMappedPort(CLICKHOUSE_PORT);
    const baseUrl = `http://${host}:${port}`;

    const testServer = await createTestServer(plugin, {
      token: "clickhouse-integration-token",
      pluginApiVersion: "0.1.0",
      context: {
        project: "integration",
        environment: "test",
        namespace: "integration-test",
        component: "analytics-ch",
        componentType: "clickhouse",
        actor: { user: "tester", groups: ["editors"] },
        settings: {
          database: CLICKHOUSE_DB,
          username: CLICKHOUSE_USER,
        },
        outputs: {
          CLICKHOUSE_HOST: host,
          CLICKHOUSE_HTTP_PORT: String(port),
          CLICKHOUSE_DATABASE: CLICKHOUSE_DB,
          CLICKHOUSE_USER,
          CLICKHOUSE_PASSWORD,
          CLICKHOUSE_URL: `http://${encodeURIComponent(CLICKHOUSE_USER)}:${encodeURIComponent(CLICKHOUSE_PASSWORD)}@${host}:${port}/${CLICKHOUSE_DB}`,
        },
      },
    });

    try {
      // Sanity check the live container HTTP endpoint directly
      const pingRes = await fetch(`${baseUrl}/ping`);
      assert.equal(pingRes.status, 200);

      // 1. sql.execute: create MergeTree table
      const createResult = await testServer.caller.sql.execute({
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

      // 2. sql.execute: insert rows
      const insertResult = await testServer.caller.sql.execute({
        sql: `
          INSERT INTO events (id, event_name, amount) VALUES
            (1, 'signup', 0),
            (2, 'upgrade', 49.5),
            (3, 'renewal', 99.0)
        `,
      });
      assert.equal(insertResult.rowCount, 0);

      // 3. sql.query: read rows back with exact order and values
      const selectResult = await testServer.caller.sql.query({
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

      // 4. sql.query: attempting a mutating INSERT via read-only query MUST be rejected by ClickHouse readonly=1
      await assert.rejects(
        () =>
          testServer.caller.sql.query({
            sql: "INSERT INTO events (id, event_name, amount) VALUES (4, 'blocked', 1.0)",
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /readonly|Cannot execute query/i);
          return true;
        },
      );

      // Confirm rejected INSERT did not mutate the table
      const verifyCount = await testServer.caller.sql.query({
        sql: "SELECT count() AS cnt FROM events",
      });
      assert.equal(verifyCount.rowCount, 1);
      assert.equal(Number(verifyCount.rows[0]?.["cnt"]), 3);

      // 5. tables.sizes: verify events appears with real row count & byte size
      const sizes = await testServer.caller.tables.sizes({
        database: CLICKHOUSE_DB,
      });
      const eventsTable = sizes.tables.find(
        (t) => t.database === CLICKHOUSE_DB && t.table === "events",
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
    } finally {
      await testServer.close();
      await container.stop();
    }
  });
});
