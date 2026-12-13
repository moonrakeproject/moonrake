import assert from "node:assert/strict";
import test from "node:test";
import type { Plugin } from "../src/lib/api/types.ts";
import { pluginDetail } from "../src/lib/plugins/detail.ts";

function makePlugin(overrides: Partial<Plugin> = {}): Plugin {
  return {
    name: "moonrake",
    ref: "ghcr.io/moonrakeproject/plugins:v0.1.0",
    scope: { type: "Cluster" },
    enabled: true,
    approvedCapabilities: ["component:read"],
    status: {
      phase: "Ready",
      version: "0.1.0",
      resolvedDigest: "sha256:abcdef1234567890",
      componentTypes: [],
      panels: [],
      actions: [],
      declaredCapabilities: ["component:read"],
    },
    ...overrides,
  };
}

test("computePermissionSummary tracks approved and pending capabilities and runtime resources", () => {
  const plugin = makePlugin({
    approvedCapabilities: ["component:read"],
    approvedRuntimePermissions: {
      kubernetes: ["postgresql.cnpg.io/v1/Cluster"],
    },
    status: {
      phase: "PendingApproval",
      declaredCapabilities: ["component:read", "jobs:run"],
      declaredRuntimePermissions: {
        kubernetes: [
          "postgresql.cnpg.io/v1/Cluster",
          "clickhouse.altinity.com/v1/ClickHouseInstallation",
        ],
      },
    },
  });

  const summary = pluginDetail.computePermissionSummary(plugin);

  assert.deepEqual(summary.capabilities, [
    { capability: "component:read", approved: true },
    { capability: "jobs:run", approved: false },
  ]);
  assert.deepEqual(summary.pendingCapabilities, ["jobs:run"]);
  assert.equal(summary.approvedRuntimeCount, 1);
  assert.equal(summary.pendingRuntimeCount, 1);
  assert.equal(summary.totalApprovedCount, 2);
  assert.equal(summary.totalPendingCount, 2);
  assert.deepEqual(summary.runtimePermissions, [
    {
      runtime: "kubernetes",
      permissions: [
        { permission: "postgresql.cnpg.io/v1/Cluster", approved: true },
        {
          permission: "clickhouse.altinity.com/v1/ClickHouseInstallation",
          approved: false,
        },
      ],
    },
  ]);
});

test("buildExtensionCatalog groups panels, actions, and counts unavailable providers", () => {
  const plugin = makePlugin({
    status: {
      phase: "Ready",
      componentTypes: [
        {
          id: "database",
          displayName: "Database",
          schemaVersion: 1,
          providers: [
            { id: "core", displayName: "Standard PostgreSQL", available: true },
            {
              id: "cnpg",
              displayName: "CloudNativePG",
              available: false,
              unavailableReason: "CNPG CRD not installed",
            },
          ],
        },
      ],
      panels: [
        { id: "sql", title: "SQL Console", componentTypes: ["database"] },
        { id: "global", title: "Global", componentTypes: ["*"] },
      ],
      actions: [
        {
          id: "database.sql.query",
          displayName: "Run SQL",
          componentTypes: ["database"],
          role: "editor",
          mutating: true,
        },
        {
          id: "shared.ping",
          displayName: "Ping",
          componentTypes: ["other"],
          role: "viewer",
          mutating: false,
        },
      ],
    },
  });

  const catalog = pluginDetail.buildExtensionCatalog(plugin);

  assert.equal(catalog.panelsByType.get("database")?.length, 1);
  assert.equal(catalog.sharedPanels.length, 1);
  assert.equal(catalog.sharedPanels[0]?.id, "global");
  assert.equal(catalog.actionsByType.get("database")?.length, 1);
  assert.equal(catalog.sharedActions.length, 1);
  assert.equal(catalog.sharedActions[0]?.id, "shared.ping");
  assert.equal(catalog.totalProviders, 2);
  assert.equal(catalog.unavailableProviders, 1);
});

test("filterComponentTypes matches across providers, outputs, panels, and actions", () => {
  const plugin = makePlugin({
    status: {
      phase: "Ready",
      componentTypes: [
        {
          id: "database",
          displayName: "Database",
          description: "Managed PostgreSQL",
          schemaVersion: 1,
          providers: [
            {
              id: "cnpg",
              displayName: "CloudNativePG",
              available: true,
            },
          ],
          outputs: [
            {
              name: "DATABASE_URL",
              description: "Connection URI",
              sensitive: true,
            },
          ],
        },
        {
          id: "kv",
          displayName: "Key-Value",
          description: "In-memory cache",
          schemaVersion: 1,
        },
      ],
      panels: [{ id: "keys", title: "Key Browser", componentTypes: ["kv"] }],
      actions: [
        {
          id: "database.backup",
          displayName: "Create backup",
          componentTypes: ["database"],
          role: "admin",
          mutating: true,
        },
      ],
    },
  });

  const catalog = pluginDetail.buildExtensionCatalog(plugin);
  const types = plugin.status.componentTypes ?? [];

  assert.deepEqual(
    pluginDetail
      .filterComponentTypes({
        types,
        panelsByType: catalog.panelsByType,
        actionsByType: catalog.actionsByType,
        query: "cloudnativepg",
      })
      .map((t) => t.id),
    ["database"],
  );

  assert.deepEqual(
    pluginDetail
      .filterComponentTypes({
        types,
        panelsByType: catalog.panelsByType,
        actionsByType: catalog.actionsByType,
        query: "DATABASE_URL",
      })
      .map((t) => t.id),
    ["database"],
  );

  assert.deepEqual(
    pluginDetail
      .filterComponentTypes({
        types,
        panelsByType: catalog.panelsByType,
        actionsByType: catalog.actionsByType,
        query: "Key Browser",
      })
      .map((t) => t.id),
    ["kv"],
  );

  assert.deepEqual(
    pluginDetail
      .filterComponentTypes({
        types,
        panelsByType: catalog.panelsByType,
        actionsByType: catalog.actionsByType,
        query: "backup",
      })
      .map((t) => t.id),
    ["database"],
  );
});

test("formatRelativeTime formats recent and older ISO timestamps", () => {
  const now = Date.parse("2026-12-13T16:00:00Z");

  assert.equal(
    pluginDetail.formatRelativeTime({
      iso: "2026-12-13T15:59:45Z",
      nowMs: now,
    }),
    "just now",
  );
  assert.equal(
    pluginDetail.formatRelativeTime({
      iso: "2026-12-13T15:48:00Z",
      nowMs: now,
    }),
    "12m ago",
  );
  assert.equal(
    pluginDetail.formatRelativeTime({
      iso: "2026-12-13T13:00:00Z",
      nowMs: now,
    }),
    "3h ago",
  );
  assert.equal(
    pluginDetail.formatRelativeTime({
      iso: "2026-12-08T16:00:00Z",
      nowMs: now,
    }),
    "5d ago",
  );
  assert.equal(
    pluginDetail.formatRelativeTime({
      iso: "2026-01-15T16:00:00Z",
      nowMs: now,
    }),
    "Jan 15, 2026",
  );
  assert.equal(
    pluginDetail.formatRelativeTime({ iso: "not-a-date", nowMs: now }),
    null,
  );
  assert.equal(
    pluginDetail.formatRelativeTime({ iso: undefined, nowMs: now }),
    null,
  );
});

test("getConditionTone maps condition statuses and approval states", () => {
  assert.equal(
    pluginDetail.getConditionTone({ type: "Ready", status: "True" }),
    "success",
  );
  assert.equal(
    pluginDetail.getConditionTone({
      type: "PermissionsApproved",
      status: "False",
      reason: "PermissionsNotApproved",
    }),
    "warning",
  );
  assert.equal(
    pluginDetail.getConditionTone({
      type: "APICompatible",
      status: "False",
      reason: "IncompatibleAPI",
    }),
    "critical",
  );
  assert.equal(
    pluginDetail.getConditionTone({ type: "Ready", status: "Unknown" }),
    "neutral",
  );
});
