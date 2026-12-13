import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

describe("@moonrake/plugins manifest contract", () => {
  const t = testPlugin(plugin);

  it("validates unified manifest with all 8 components, 11 unique panels, and capabilities", () => {
    const manifest = t.validate({ uiEntry: "entry.js" });
    assert.equal(manifest.name, "moonrake");
    assert.equal(manifest.displayName, "Moonrake");
    assert.deepEqual(manifest.capabilities, [
      "component:read",
      "component:write",
      "jobs:run",
    ]);
    assert.deepEqual(
      manifest.componentTypes.map((c) => c.id),
      [
        "app",
        "database",
        "kv",
        "nats",
        "clickhouse",
        "meilisearch",
        "object-storage",
        "keycloak",
      ],
    );
    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      [
        "overview",
        "deployments",
        "database-sql-console",
        "database-tables",
        "keys",
        "streams",
        "clickhouse-sql-console",
        "clickhouse-tables",
        "playground",
        "buckets",
        "admin",
      ],
    );
    assert.equal(new Set(manifest.panels.map((p) => p.id)).size, 11);
  });
});
