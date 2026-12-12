import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ActionValidationError,
  createCanProxy,
  PluginError,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import { createTestCaller } from "@moonrake/plugin/test";
import panels from "./panels.ts";
import { plugin } from "./plugin.ts";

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

describe("clickhouse plugin", () => {
  it("serializes a valid manifest with nested actions, lazy panels, and matching schema snapshot", () => {
    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
      uiEntry: "entry.js",
      pluginApiVersion: "0.1.0",
    });

    assert.equal(manifest.name, "clickhouse");
    assert.equal(manifest.uiEntry, "entry.js");
    assert.equal(
      manifest.backend?.image,
      "ghcr.io/moonrakeproject/plugin-clickhouse-backend:0.1.0",
    );
    assert.equal(manifest.componentTypes.length, 1);
    assert.equal(manifest.componentTypes[0]?.id, "clickhouse");
    assert.equal(manifest.componentTypes[0]?.schemaVersion, 1);
    assert.equal(manifest.componentTypes[0]?.workload.kind, "stateful");
    assert.equal(
      manifest.componentTypes[0]?.workload.image,
      "clickhouse/clickhouse-server:{{ .settings.version }}-alpine",
    );
    assert.equal(manifest.capabilities, undefined);

    const outputNames = manifest.componentTypes[0]?.outputs.map((o) => o.name);
    assert.deepEqual(outputNames, [
      "CLICKHOUSE_HOST",
      "CLICKHOUSE_HTTP_PORT",
      "CLICKHOUSE_NATIVE_PORT",
      "CLICKHOUSE_HTTP_URL",
      "CLICKHOUSE_DATABASE",
      "CLICKHOUSE_USER",
      "CLICKHOUSE_PASSWORD",
    ]);

    const sensitiveOutputs = manifest.componentTypes[0]?.outputs
      .filter((o) => o.sensitive)
      .map((o) => o.name);
    assert.deepEqual(sensitiveOutputs, ["CLICKHOUSE_PASSWORD"]);

    assert.deepEqual(
      manifest.actions.map((a) => ({
        id: a.id,
        role: a.role,
        mutating: a.mutating,
      })),
      [
        { id: "sql-query", role: "viewer", mutating: false },
        { id: "sql-execute", role: "editor", mutating: true },
        { id: "tables-sizes", role: "viewer", mutating: false },
      ],
    );

    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["sql-console", "tables"],
    );

    const canQueryOnly = createCanProxy<typeof plugin.actions>(
      new Set(["sql-query"]),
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

  it("rejects actions with PRECONDITION_FAILED when required outputs are missing", async () => {
    const caller = createTestCaller(plugin, {
      component: "analytics-ch",
      componentType: "clickhouse",
      outputs: {},
    });

    await assert.rejects(
      () => caller.sql.query({ sql: "SELECT 1" }),
      (err: unknown) => {
        assert.ok(err instanceof PluginError);
        assert.equal(err.code, "PRECONDITION_FAILED");
        return true;
      },
    );

    await assert.rejects(
      () => caller.tables.sizes(),
      (err: unknown) => {
        assert.ok(err instanceof PluginError);
        assert.equal(err.code, "PRECONDITION_FAILED");
        return true;
      },
    );
  });

  it("validates action inputs with Zod before connecting to ClickHouse", async () => {
    const caller = createTestCaller(plugin, {
      component: "analytics-ch",
      componentType: "clickhouse",
      outputs: {},
    });

    await assert.rejects(
      () => caller.sql.query({ sql: "" }),
      (err: unknown) => {
        assert.ok(err instanceof ActionValidationError);
        assert.equal(err.phase, "input");
        return true;
      },
    );

    await assert.rejects(
      () => caller.sql.query({ sql: "SELECT 1", limit: 20_000 }),
      (err: unknown) => {
        assert.ok(err instanceof ActionValidationError);
        assert.equal(err.phase, "input");
        return true;
      },
    );

    await assert.rejects(
      () => caller.sql.execute({ sql: "" }),
      (err: unknown) => {
        assert.ok(err instanceof ActionValidationError);
        assert.equal(err.phase, "input");
        return true;
      },
    );
  });
});
