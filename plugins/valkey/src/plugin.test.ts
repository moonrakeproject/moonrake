import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compileSettingsSchema,
  createCanProxy,
  PluginError,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import { createTestCaller, createTestServer } from "@moonrake/plugin/test";
import { valkeySettings } from "./component.ts";
import panels from "./panels.ts";
import { plugin } from "./plugin.ts";
import {
  type ValkeyClient,
  type ValkeyStreamEntry,
  type ValkeyZSetMember,
  valkeyClient,
} from "./valkey_client.ts";

type StoredEntry =
  | { readonly type: "string"; value: string; ttl: number }
  | { readonly type: "hash"; value: Record<string, string>; ttl: number }
  | { readonly type: "list"; value: string[]; ttl: number }
  | { readonly type: "set"; value: Set<string>; ttl: number }
  | {
      readonly type: "zset";
      value: ValkeyZSetMember[];
      ttl: number;
    }
  | {
      readonly type: "stream";
      value: ValkeyStreamEntry[];
      ttl: number;
    };

function globMatch(pattern: string, key: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(key);
}

function createInMemoryValkeyClient(overrides?: Partial<ValkeyClient>): {
  client: ValkeyClient;
  getCloseCount: () => number;
} {
  let closeCount = 0;
  const store = new Map<string, StoredEntry>([
    ["greeting", { type: "string", value: "hello world", ttl: -1 }],
    [
      "user:1",
      {
        type: "hash",
        value: { name: "Ada", role: "admin" },
        ttl: 300,
      },
    ],
    ["queue:jobs", { type: "list", value: ["job-1", "job-2"], ttl: -1 }],
    ["tags:featured", { type: "set", value: new Set(["ts", "k8s"]), ttl: -1 }],
    [
      "leaderboard",
      {
        type: "zset",
        value: [
          { member: "alice", score: 10 },
          { member: "bob", score: 25.5 },
        ],
        ttl: -1,
      },
    ],
    [
      "events:audit",
      {
        type: "stream",
        value: [
          { id: "1700000000000-0", fields: { action: "deploy", ok: "1" } },
        ],
        ttl: -1,
      },
    ],
  ]);

  const client: ValkeyClient = {
    async ping() {
      return "PONG";
    },
    async scan(args = {}) {
      const pattern = args.pattern ?? "*";
      const matched = [...store.keys()]
        .filter((k) => globMatch(pattern, k))
        .sort();
      return { cursor: "0", keys: matched };
    },
    async type(key) {
      return store.get(key)?.type ?? "none";
    },
    async ttl(key) {
      return store.get(key)?.ttl ?? -2;
    },
    async get(key) {
      const entry = store.get(key);
      return entry && entry.type === "string" ? entry.value : null;
    },
    async set(args) {
      store.set(args.key, {
        type: "string",
        value: args.value,
        ttl: args.ttlSeconds ?? -1,
      });
    },
    async expire(key, ttlSeconds) {
      const entry = store.get(key);
      if (!entry) {
        return 0;
      }
      entry.ttl = ttlSeconds;
      return 1;
    },
    async del(keys) {
      let deleted = 0;
      for (const key of keys) {
        if (store.delete(key)) {
          deleted += 1;
        }
      }
      return deleted;
    },
    async hgetall(key) {
      const entry = store.get(key);
      return entry && entry.type === "hash" ? { ...entry.value } : {};
    },
    async hset(key, entries) {
      const copy = { ...entries };
      store.set(key, { type: "hash", value: copy, ttl: -1 });
      return Object.keys(copy).length;
    },
    async lrange(key, start = 0, stop = 199) {
      const entry = store.get(key);
      if (entry?.type !== "list") {
        return [];
      }
      return entry.value.slice(start, stop + 1);
    },
    async rpush(key, values) {
      store.set(key, { type: "list", value: [...values], ttl: -1 });
      return values.length;
    },
    async smembers(key) {
      const entry = store.get(key);
      return entry && entry.type === "set" ? [...entry.value] : [];
    },
    async sadd(key, members) {
      const next = new Set(members);
      store.set(key, { type: "set", value: next, ttl: -1 });
      return next.size;
    },
    async zrangeWithScores(key, start = 0, stop = 199) {
      const entry = store.get(key);
      if (entry?.type !== "zset") {
        return [];
      }
      return entry.value.slice(start, stop + 1);
    },
    async zadd(key, members) {
      store.set(key, { type: "zset", value: [...members], ttl: -1 });
      return members.length;
    },
    async xrange(key, _start = "-", _end = "+", count = 100) {
      const entry = store.get(key);
      if (entry?.type !== "stream") {
        return [];
      }
      return entry.value.slice(0, count);
    },
    async dbsize() {
      return store.size;
    },
    async info() {
      return [
        "# Server",
        "valkey_version:8.1.0",
        "uptime_in_seconds:420",
        "# Clients",
        "connected_clients:3",
        "# Memory",
        "used_memory_human:1.25M",
        "maxmemory_human:256.00M",
        "# Stats",
        "keyspace_hits:120",
        "keyspace_misses:30",
      ].join("\r\n");
    },
    async close() {
      closeCount += 1;
    },
    ...overrides,
  };

  return { client, getCloseCount: () => closeCount };
}

describe("@moonrake/plugin-valkey", () => {
  it("compiles settings schema metadata and serializes a valid plugin manifest", () => {
    const compiled = compileSettingsSchema(valkeySettings);
    assert.equal(compiled.type, "object");
    assert.equal(compiled.properties["version"]?.title, "Valkey Version");
    assert.equal(
      compiled.properties["version"]?.["x-moonrake"]?.widget,
      undefined,
    );
    assert.equal(
      compiled.properties["version"]?.["x-moonrake"]?.group,
      "Engine",
    );
    assert.equal(compiled.properties["memoryMb"]?.["x-moonrake"]?.unit, "MiB");
    assert.equal(
      compiled.properties["storageSize"]?.["x-moonrake"]?.group,
      "Storage",
    );
    assert.equal(
      compiled.properties["passwordSecretRef"]?.["x-moonrake"]?.group,
      "Security",
    );

    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
      uiEntry: "entry.js",
    });
    assert.equal(manifest.name, "valkey");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.uiEntry, "entry.js");
    assert.equal(manifest.declaredPermissions, undefined);
    assert.equal(manifest.componentTypes.length, 1);

    const valkeyType = manifest.componentTypes[0];
    assert.ok(valkeyType);
    assert.equal(valkeyType.id, "valkey");
    assert.deepEqual(
      valkeyType.outputs.map((o) => ({ name: o.name, sensitive: o.sensitive })),
      [
        { name: "VALKEY_HOST", sensitive: false },
        { name: "VALKEY_PORT", sensitive: false },
        { name: "VALKEY_PASSWORD", sensitive: true },
        { name: "VALKEY_URL", sensitive: true },
        { name: "REDIS_URL", sensitive: true },
      ],
    );

    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["keys"],
    );
    assert.deepEqual(
      manifest.actions.map((a) => a.id),
      ["scan-keys", "get-key", "set-key", "delete-key", "stats"],
    );
  });

  it("evaluates panel visibility synchronously with createCanProxy", () => {
    const keysPanel = panels.find((p) => p.id === "keys");
    assert.ok(keysPanel?.visible);

    const baseCtx = {
      settings: valkeySettings.parse({}),
      component: {
        name: "cache",
        type: "valkey",
        project: "acme",
        environment: "prod",
      },
    };

    const canScan = createCanProxy<typeof plugin.actions>(
      new Set(["scan-keys"]),
    );
    const canNone = createCanProxy<typeof plugin.actions>(new Set(["stats"]));

    assert.equal(keysPanel.visible({ ...baseCtx, can: canScan }), true);
    assert.equal(keysPanel.visible({ ...baseCtx, can: canNone }), false);
  });

  it("uses ctx.serviceHost, closes client in finally, and maps errors to PluginError", async () => {
    const stub = createInMemoryValkeyClient({
      async dbsize() {
        return 7;
      },
    });
    let receivedHost = "";
    let receivedPort = 0;

    valkeyClient.setClientFactory(async (args) => {
      receivedHost = args.host;
      receivedPort = args.port;
      return stub.client;
    });

    try {
      // Uses ctx.serviceHost when VALKEY_HOST output is omitted
      const caller = createTestCaller(plugin, {
        project: "acme",
        environment: "prod",
        namespace: "acme-prod",
        component: "cache",
        componentType: "valkey",
        outputs: {
          VALKEY_PORT: "6379",
        },
      });

      const statsResult = await caller.stats();
      assert.equal(statsResult.dbSize, 7);
      assert.equal(receivedHost, "cache.acme-prod.svc");
      assert.equal(receivedPort, 6379);
      assert.equal(stub.getCloseCount(), 1);

      // Invalid hash payload raises PluginError("BAD_REQUEST") and still closes client
      await assert.rejects(
        () =>
          caller.setKey({
            key: "bad:hash",
            type: "hash",
            value: ["not-an-object"],
          }),
        (err: unknown) =>
          err instanceof PluginError && err.code === "BAD_REQUEST",
      );
      assert.equal(stub.getCloseCount(), 2);

      // Auth failure from ioredis maps to PluginError("UNAUTHORIZED")
      valkeyClient.setClientFactory(async () => {
        const err = new Error("WRONGPASS invalid password");
        err.name = "ReplyError";
        throw err;
      });
      await assert.rejects(
        () => caller.stats(),
        (err: unknown) =>
          err instanceof PluginError && err.code === "UNAUTHORIZED",
      );

      // Network failure maps to PluginError("UNAVAILABLE") via PluginError.fromError
      valkeyClient.setClientFactory(async () => {
        const err = Object.assign(
          new Error("connect ECONNREFUSED 127.0.0.1:6379"),
          {
            code: "ECONNREFUSED",
          },
        );
        throw err;
      });
      await assert.rejects(
        () => caller.stats(),
        (err: unknown) =>
          err instanceof PluginError && err.code === "UNAVAILABLE",
      );

      // Command ReplyError maps to PluginError("BAD_REQUEST")
      valkeyClient.setClientFactory(async () => {
        const err = new Error(
          "WRONGTYPE Operation against a key holding the wrong kind of value",
        );
        err.name = "ReplyError";
        throw err;
      });
      await assert.rejects(
        () => caller.stats(),
        (err: unknown) =>
          err instanceof PluginError && err.code === "BAD_REQUEST",
      );
    } finally {
      valkeyClient.resetClientFactory();
    }
  });

  it("runs scanKeys, getKey across all Valkey types, setKey, deleteKey, and stats over ConnectRPC", async () => {
    const stub = createInMemoryValkeyClient();
    valkeyClient.setClientFactory(async () => stub.client);

    const token = "valkey-plugin-secret-token";
    const server = await createTestServer(plugin, {
      token,
      context: {
        project: "acme",
        environment: "prod",
        namespace: "acme-prod",
        component: "cache",
        componentType: "valkey",
        actor: { user: "editor", groups: ["moonrake:editors"] },
        outputs: {
          VALKEY_HOST: "127.0.0.1",
          VALKEY_PORT: "6379",
          VALKEY_PASSWORD: "valkey-test-password",
        },
      },
    });

    try {
      // 1. Unauthenticated request rejected
      const unauthRes = await fetch(
        `${server.url}/moonrake.plugin.v1.PluginService/InvokeAction`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "connect-protocol-version": "1",
          },
          body: JSON.stringify({
            action: "stats",
            payloadJson: "{}",
          }),
        },
      );
      assert.equal(unauthRes.status, 401);

      // 2. stats
      const statsRes = await server.caller.stats();
      assert.equal(statsRes.pong, "PONG");
      assert.equal(statsRes.dbSize, 6);
      assert.equal(statsRes.version, "8.1.0");
      assert.equal(statsRes.connectedClients, 3);

      // 3. scanKeys
      const scanRes = await server.caller.scanKeys({ pattern: "*" });
      assert.equal(scanRes.cursor, "0");
      assert.equal(scanRes.keys.length, 6);

      // 4. getKey across string, hash, list, set, zset, stream
      const strKey = await server.caller.getKey({ key: "greeting" });
      assert.deepEqual(strKey, {
        key: "greeting",
        exists: true,
        type: "string",
        ttl: -1,
        value: "hello world",
      });

      const hashKey = await server.caller.getKey({ key: "user:1" });
      assert.deepEqual(hashKey, {
        key: "user:1",
        exists: true,
        type: "hash",
        ttl: 300,
        value: { name: "Ada", role: "admin" },
      });

      const listKey = await server.caller.getKey({ key: "queue:jobs" });
      assert.deepEqual(listKey, {
        key: "queue:jobs",
        exists: true,
        type: "list",
        ttl: -1,
        value: ["job-1", "job-2"],
      });

      const setKey = await server.caller.getKey({ key: "tags:featured" });
      assert.equal(setKey.type, "set");
      assert.ok(Array.isArray(setKey.value));
      assert.deepEqual([...setKey.value].sort(), ["k8s", "ts"]);

      const zsetKey = await server.caller.getKey({ key: "leaderboard" });
      assert.deepEqual(zsetKey, {
        key: "leaderboard",
        exists: true,
        type: "zset",
        ttl: -1,
        value: [
          { member: "alice", score: 10 },
          { member: "bob", score: 25.5 },
        ],
      });

      const streamKey = await server.caller.getKey({ key: "events:audit" });
      assert.deepEqual(streamKey, {
        key: "events:audit",
        exists: true,
        type: "stream",
        ttl: -1,
        value: [
          { id: "1700000000000-0", fields: { action: "deploy", ok: "1" } },
        ],
      });

      // 5. setKey (string + hash with TTL) and read back
      const setRes = await server.caller.setKey({
        key: "session:abc",
        type: "string",
        value: "active",
        ttlSeconds: 120,
      });
      assert.deepEqual(setRes, {
        key: "session:abc",
        type: "string",
        ok: true,
      });

      const readBack = await server.caller.getKey({ key: "session:abc" });
      assert.deepEqual(readBack, {
        key: "session:abc",
        exists: true,
        type: "string",
        ttl: 120,
        value: "active",
      });

      await server.caller.setKey({
        key: "profile:2",
        type: "hash",
        value: { plan: "pro" },
        ttlSeconds: 60,
      });
      const hashBack = await server.caller.getKey({ key: "profile:2" });
      assert.deepEqual(hashBack, {
        key: "profile:2",
        exists: true,
        type: "hash",
        ttl: 60,
        value: { plan: "pro" },
      });

      // 6. deleteKey and confirm missing
      const delRes = await server.caller.deleteKey({ keys: ["session:abc"] });
      assert.deepEqual(delRes, { deleted: 1 });

      const missing = await server.caller.getKey({ key: "session:abc" });
      assert.deepEqual(missing, {
        key: "session:abc",
        exists: false,
        type: "none",
        ttl: -2,
        value: null,
      });
    } finally {
      valkeyClient.resetClientFactory();
      await server.close();
    }
  });
});
