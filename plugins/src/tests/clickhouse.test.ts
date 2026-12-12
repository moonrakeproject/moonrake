import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActionValidationError, PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

describe("@moonrake/plugins (clickhouse)", () => {
  const t = testPlugin(plugin);

  it("exposes clickhouse panels and actions in the unified manifest", () => {
    const manifest = t.validate();
    assert.equal(manifest.name, "moonrake");
    assert.deepEqual(
      manifest.panels
        .filter((p) => p.componentTypes.includes("clickhouse"))
        .map((p) => p.id),
      ["clickhouse-sql-console", "clickhouse-tables"],
    );
    assert.deepEqual(
      manifest.actions
        .filter((a) => a.id.startsWith("clickhouse-"))
        .map((a) => a.id),
      [
        "clickhouse-sql-query",
        "clickhouse-sql-execute",
        "clickhouse-tables-sizes",
      ],
    );
  });

  it("renders workload ports, env, resources, and outputs from settings", () => {
    const def = t.component("clickhouse");
    assert.equal(
      def.workload.image,
      "clickhouse/clickhouse-server:25.3-alpine",
    );
    assert.deepEqual(
      def.workload.ports.map((p) => ({ name: p.name, port: p.port })),
      [
        { name: "http", port: 8123 },
        { name: "native", port: 9000 },
      ],
    );
    assert.equal(def.workload.env["CLICKHOUSE_DB"], "default");
    assert.equal(def.workload.env["CLICKHOUSE_USER"], "default");
    assert.equal(def.workload.env["CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT"], "1");
    assert.equal(def.secrets["password"]?.length, 32);
    assert.equal(
      def.workload.env["CLICKHOUSE_PASSWORD"],
      def.secrets["password"],
    );
    assert.equal(def.outputs.CLICKHOUSE_HTTP_PORT, "8123");
    assert.equal(def.outputs.CLICKHOUSE_NATIVE_PORT, "9000");
    assert.equal(
      def.outputs.CLICKHOUSE_HTTP_URL,
      `http://${def.outputs.CLICKHOUSE_HOST}:8123`,
    );
    assert.equal(def.outputs.CLICKHOUSE_DATABASE, "default");
    assert.equal(def.outputs.CLICKHOUSE_USER, "default");
    assert.equal(def.outputs.CLICKHOUSE_PASSWORD, def.secrets["password"]);

    const custom = t.component("clickhouse", {
      version: "24.8",
      database: "analytics",
      username: "analyst",
      storageSize: "100Gi",
      cpu: "2",
      memory: "8Gi",
    });
    assert.equal(
      custom.workload.image,
      "clickhouse/clickhouse-server:24.8-alpine",
    );
    assert.equal(custom.workload.env["CLICKHOUSE_DB"], "analytics");
    assert.equal(custom.workload.env["CLICKHOUSE_USER"], "analyst");
    assert.equal(custom.workload.volumes[0]?.size, "100Gi");
    assert.equal(custom.workload.resources.cpu, "2");
    assert.equal(custom.workload.resources.memory, "8Gi");
    assert.equal(custom.outputs.CLICKHOUSE_DATABASE, "analytics");
    assert.equal(custom.outputs.CLICKHOUSE_USER, "analyst");
  });

  it("enforces role-based panel visibility and RBAC action permissions", async () => {
    const instance = t.component("clickhouse");

    const viewer = instance.with({ role: "viewer" });
    assert.deepEqual(viewer.visiblePanels(), [
      "clickhouse-sql-console",
      "clickhouse-tables",
    ]);
    await assert.rejects(
      () =>
        viewer.actions.clickhouse.sql.execute({ sql: "DROP TABLE events" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const none = instance.with({ role: "none" });
    assert.deepEqual(none.visiblePanels(), []);
    await assert.rejects(
      () => none.actions.clickhouse.sql.query({ sql: "SELECT 1" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => none.actions.clickhouse.tables.sizes(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    assert.deepEqual(
      instance.with({ allow: ["clickhouse.sql.query"] }).visiblePanels(),
      ["clickhouse-sql-console"],
    );
    assert.deepEqual(
      instance.with({ allow: ["clickhouse.tables.sizes"] }).visiblePanels(),
      ["clickhouse-tables"],
    );
  });

  it("validates action inputs and rejects missing required outputs", async () => {
    const instance = t.component("clickhouse");

    await assert.rejects(
      () => instance.actions.clickhouse.sql.query({ sql: "" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () =>
        instance.actions.clickhouse.sql.query({
          sql: "SELECT 1",
          limit: 20_000,
        }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => instance.actions.clickhouse.sql.execute({ sql: "" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    const missingCreds = instance.with({
      outputs: { CLICKHOUSE_USER: "", CLICKHOUSE_PASSWORD: "" },
    });
    await assert.rejects(
      () => missingCreds.actions.clickhouse.sql.query({ sql: "SELECT 1" }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
    await assert.rejects(
      () => missingCreds.actions.clickhouse.tables.sizes(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
  });
});
