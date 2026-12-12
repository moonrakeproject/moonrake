import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PluginError } from "@moonrake/plugin";
import { createTestCaller, createTestServer } from "@moonrake/plugin/test";
import { GenericContainer, Wait } from "testcontainers";
import { plugin } from "./plugin.ts";

const CONNECT_CODE_UNAUTHENTICATED = 16;

function isUnauthenticatedConnectError(err: unknown): boolean {
  if (!(err instanceof Error) || err.name !== "ConnectError") {
    return false;
  }
  const hasCode = "code" in err && err.code === CONNECT_CODE_UNAUTHENTICATED;
  const upperMsg = err.message.toUpperCase();
  return (
    hasCode &&
    (upperMsg.includes("WRONGPASS") ||
      upperMsg.includes("NOAUTH") ||
      upperMsg.includes("UNAUTHENTICATED"))
  );
}

describe("@moonrake/plugin-valkey integration (real Valkey container)", () => {
  it("runs stats.get, keys.set, keys.get, keys.scan, keys.del, and auth errors against live Valkey", async () => {
    const password = "valkey-it-secret-password";
    const container = await new GenericContainer("valkey/valkey:8-alpine")
      .withExposedPorts(6379)
      .withCommand(["valkey-server", "--requirepass", password])
      .withWaitStrategy(Wait.forLogMessage("Ready to accept connections"))
      .start();

    try {
      const host = container.getHost();
      const port = String(container.getMappedPort(6379));
      const baseContext = {
        project: "acme",
        environment: "integration",
        namespace: "acme-integration",
        component: "cache",
        componentType: "valkey",
        actor: { user: "editor", groups: ["moonrake:editors"] },
        outputs: {
          VALKEY_HOST: host,
          VALKEY_PORT: port,
          VALKEY_PASSWORD: password,
        },
      };

      const server = await createTestServer(plugin, {
        token: "valkey-integration-token",
        context: baseContext,
      });

      try {
        // 1. stats.get against real Valkey
        const statsRes = await server.caller.stats.get();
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

        // 2. keys.set (string + TTL) -> keys.get
        const key = "integration:session:42";
        const setRes = await server.caller.keys.set({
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

        const getRes = await server.caller.keys.get({ key });
        assert.equal(getRes.key, key);
        assert.equal(getRes.exists, true);
        assert.equal(getRes.type, "string");
        assert.equal(getRes.value, "active-session-payload");
        assert.ok(
          getRes.ttl > 0 && getRes.ttl <= 120,
          `expected TTL in (0, 120], got ${getRes.ttl}`,
        );

        // 3. keys.set & keys.get for hash and zset
        await server.caller.keys.set({
          key: "integration:user:1",
          type: "hash",
          value: { name: "Ada", role: "admin" },
        });
        const hashRes = await server.caller.keys.get({
          key: "integration:user:1",
        });
        assert.equal(hashRes.type, "hash");
        assert.deepEqual(hashRes.value, { name: "Ada", role: "admin" });

        await server.caller.keys.set({
          key: "integration:scores",
          type: "zset",
          value: [
            { member: "alice", score: 10 },
            { member: "bob", score: 25.5 },
          ],
        });
        const zsetRes = await server.caller.keys.get({
          key: "integration:scores",
        });
        assert.equal(zsetRes.type, "zset");
        assert.deepEqual(zsetRes.value, [
          { member: "alice", score: 10 },
          { member: "bob", score: 25.5 },
        ]);

        // 4. keys.scan finds the key matching pattern
        const scannedKeys: { key: string; type: string; ttl: number }[] = [];
        let cursor = "0";
        do {
          const scanRes = await server.caller.keys.scan({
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

        // 5. keys.del -> keys.get confirms deletion
        const delRes = await server.caller.keys.del({ keys: [key] });
        assert.deepEqual(delRes, { deleted: 1 });

        const missingRes = await server.caller.keys.get({ key });
        assert.deepEqual(missingRes, {
          key,
          exists: false,
          type: "none",
          ttl: -2,
          value: null,
        });
      } finally {
        await server.close();
      }

      // 6. Wrong password maps to PluginError("UNAUTHORIZED") and ConnectError(Unauthenticated)
      const wrongPasswordContext = {
        ...baseContext,
        outputs: {
          VALKEY_HOST: host,
          VALKEY_PORT: port,
          VALKEY_PASSWORD: "definitely-wrong-password",
        },
      };

      const badCaller = createTestCaller(plugin, wrongPasswordContext);
      await assert.rejects(
        () => badCaller.stats.get(),
        (err: unknown) =>
          err instanceof PluginError && err.code === "UNAUTHORIZED",
      );

      const badServer = await createTestServer(plugin, {
        token: "valkey-integration-token",
        context: wrongPasswordContext,
      });
      try {
        await assert.rejects(
          () => badServer.caller.stats.get(),
          (err: unknown) => isUnauthenticatedConnectError(err),
        );
      } finally {
        await badServer.close();
      }
    } finally {
      await container.stop();
    }
  });
});
