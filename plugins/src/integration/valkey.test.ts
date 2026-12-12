import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

describe("@moonrake/plugins (valkey) integration (real Valkey container)", () => {
  const t = testPlugin(plugin);

  it("runs stats.get, keys.set, keys.get, keys.scan, keys.del, and auth errors against live Valkey", async () => {
    await using cache = await t
      .component("valkey")
      .with({
        project: "acme",
        environment: "integration",
        namespace: "acme-integration",
        component: "cache",
        actor: { user: "editor", groups: ["moonrake:editors"] },
      })
      .start();

    // 1. valkey.stats.get against real Valkey
    const statsRes = await cache.actions.valkey.stats.get();
    assert.equal(statsRes.pong, "PONG");
    assert.ok(
      statsRes.version.length > 0 && statsRes.version !== "unknown",
      `expected real Valkey version, got "${statsRes.version}"`,
    );
    assert.ok(
      statsRes.uptimeSeconds >= 0,
      `expected non-negative uptime, got ${statsRes.uptimeSeconds}`,
    );
    assert.ok(
      statsRes.connectedClients >= 1,
      `expected connectedClients >= 1, got ${statsRes.connectedClients}`,
    );

    // 2. valkey.keys.set (string + TTL) -> valkey.keys.get
    const key = "integration:session:42";
    const setRes = await cache.actions.valkey.keys.set({
      key,
      type: "string",
      value: "active-session-payload",
      ttlSeconds: 120,
    });
    assert.deepEqual(setRes, {
      key,
      type: "string",
      ok: true,
    });

    const getRes = await cache.actions.valkey.keys.get({ key });
    assert.equal(getRes.key, key);
    assert.equal(getRes.exists, true);
    assert.equal(getRes.type, "string");
    assert.equal(getRes.value, "active-session-payload");
    assert.ok(
      getRes.ttl > 0 && getRes.ttl <= 120,
      `expected TTL in (0, 120], got ${getRes.ttl}`,
    );

    // 3. valkey.keys.set & valkey.keys.get for hash and zset
    await cache.actions.valkey.keys.set({
      key: "integration:user:1",
      type: "hash",
      value: { name: "Ada", role: "admin" },
    });
    const hashRes = await cache.actions.valkey.keys.get({
      key: "integration:user:1",
    });
    assert.equal(hashRes.type, "hash");
    assert.deepEqual(hashRes.value, { name: "Ada", role: "admin" });

    await cache.actions.valkey.keys.set({
      key: "integration:scores",
      type: "zset",
      value: [
        { member: "alice", score: 10 },
        { member: "bob", score: 25.5 },
      ],
    });
    const zsetRes = await cache.actions.valkey.keys.get({
      key: "integration:scores",
    });
    assert.equal(zsetRes.type, "zset");
    assert.deepEqual(zsetRes.value, [
      { member: "alice", score: 10 },
      { member: "bob", score: 25.5 },
    ]);

    // 4. valkey.keys.scan finds the key matching pattern
    const scannedKeys: { key: string; type: string; ttl: number }[] = [];
    let cursor = "0";
    do {
      const scanRes = await cache.actions.valkey.keys.scan({
        pattern: "integration:*",
        cursor,
        count: 50,
      });
      scannedKeys.push(...scanRes.keys);
      cursor = scanRes.cursor;
    } while (cursor !== "0");

    const found = scannedKeys.find((entry) => entry.key === key);
    assert.ok(found, `expected keys.scan to find "${key}"`);
    assert.equal(found.type, "string");
    assert.ok(found.ttl > 0);

    // 5. valkey.keys.del -> valkey.keys.get confirms deletion
    const delRes = await cache.actions.valkey.keys.del({ keys: [key] });
    assert.deepEqual(delRes, { deleted: 1 });

    const missingRes = await cache.actions.valkey.keys.get({ key });
    assert.deepEqual(missingRes, {
      key,
      exists: false,
      type: "none",
      ttl: -2,
      value: null,
    });

    // 6. Wrong password maps to PluginError("UNAUTHORIZED") over ConnectRPC
    const badAuth = cache.with({
      outputs: { VALKEY_PASSWORD: "definitely-wrong-password" },
    });
    await assert.rejects(
      () => badAuth.actions.valkey.stats.get(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "UNAUTHORIZED",
    );
  });
});
