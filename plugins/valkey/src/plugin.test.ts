import assert from "node:assert/strict";
import * as net from "node:net";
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
import { type RespClient, RespError, resp } from "./resp.ts";

function encodeSimpleString(str: string): string {
  return `+${str}\r\n`;
}

function encodeError(msg: string): string {
  return `-${msg}\r\n`;
}

function encodeInt(n: number): string {
  return `:${n}\r\n`;
}

function encodeBulk(str: string | null): string {
  if (str === null) {
    return "$-1\r\n";
  }
  return `$${Buffer.byteLength(str, "utf8")}\r\n${str}\r\n`;
}

function encodeArray(items: readonly string[]): string {
  return `*${items.length}\r\n${items.join("")}`;
}

type StoredEntry =
  | { readonly type: "string"; value: string; ttl: number }
  | { readonly type: "hash"; value: Record<string, string>; ttl: number }
  | { readonly type: "list"; value: string[]; ttl: number }
  | { readonly type: "set"; value: Set<string>; ttl: number }
  | {
      readonly type: "zset";
      value: { member: string; score: number }[];
      ttl: number;
    }
  | {
      readonly type: "stream";
      value: { id: string; fields: Record<string, string> }[];
      ttl: number;
    };

function globMatch(pattern: string, key: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(key);
}

async function startMockRespServer(password: string): Promise<{
  host: string;
  port: number;
  close: () => Promise<void>;
}> {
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

  const server = net.createServer((socket) => {
    const parser = resp.createParser();
    let authed = password.length === 0;

    socket.on("data", (chunk: Buffer) => {
      const frames = parser.push(chunk);
      for (const frame of frames) {
        if (!Array.isArray(frame.value) || frame.value.length === 0) {
          socket.write(encodeError("ERR invalid command"));
          continue;
        }
        const args = frame.value.map((v) => String(v ?? ""));
        const cmd = (args[0] ?? "").toUpperCase();

        if (cmd === "AUTH") {
          if (args[1] === password) {
            authed = true;
            socket.write(encodeSimpleString("OK"));
          } else {
            socket.write(encodeError("WRONGPASS invalid password"));
          }
          continue;
        }

        if (!authed) {
          socket.write(encodeError("NOAUTH Authentication required."));
          continue;
        }

        switch (cmd) {
          case "PING":
            socket.write(encodeSimpleString("PONG"));
            break;

          case "DBSIZE":
            socket.write(encodeInt(store.size));
            break;

          case "INFO":
            socket.write(
              encodeBulk(
                [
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
                ].join("\r\n"),
              ),
            );
            break;

          case "SCAN": {
            let pattern = "*";
            for (let i = 2; i < args.length; i++) {
              if ((args[i] ?? "").toUpperCase() === "MATCH" && args[i + 1]) {
                pattern = args[i + 1] ?? "*";
              }
            }
            const matched = [...store.keys()]
              .filter((k) => globMatch(pattern, k))
              .sort();
            socket.write(
              encodeArray([
                encodeBulk("0"),
                encodeArray(matched.map((k) => encodeBulk(k))),
              ]),
            );
            break;
          }

          case "TYPE": {
            const entry = store.get(args[1] ?? "");
            socket.write(encodeSimpleString(entry ? entry.type : "none"));
            break;
          }

          case "TTL": {
            const entry = store.get(args[1] ?? "");
            socket.write(encodeInt(entry ? entry.ttl : -2));
            break;
          }

          case "GET": {
            const entry = store.get(args[1] ?? "");
            socket.write(
              encodeBulk(entry && entry.type === "string" ? entry.value : null),
            );
            break;
          }

          case "SET": {
            const key = args[1] ?? "";
            const val = args[2] ?? "";
            let ttl = -1;
            if ((args[3] ?? "").toUpperCase() === "EX" && args[4]) {
              ttl = Number.parseInt(args[4], 10);
            }
            store.set(key, { type: "string", value: val, ttl });
            socket.write(encodeSimpleString("OK"));
            break;
          }

          case "EXPIRE": {
            const entry = store.get(args[1] ?? "");
            const ttl = Number.parseInt(args[2] ?? "-1", 10);
            if (entry) {
              entry.ttl = ttl;
              socket.write(encodeInt(1));
            } else {
              socket.write(encodeInt(0));
            }
            break;
          }

          case "DEL": {
            let count = 0;
            for (const key of args.slice(1)) {
              if (store.delete(key)) {
                count += 1;
              }
            }
            socket.write(encodeInt(count));
            break;
          }

          case "HGETALL": {
            const entry = store.get(args[1] ?? "");
            const flat: string[] = [];
            if (entry && entry.type === "hash") {
              for (const [k, v] of Object.entries(entry.value)) {
                flat.push(encodeBulk(k), encodeBulk(v));
              }
            }
            socket.write(encodeArray(flat));
            break;
          }

          case "HSET": {
            const key = args[1] ?? "";
            const map: Record<string, string> = {};
            for (let i = 2; i + 1 < args.length; i += 2) {
              map[args[i] ?? ""] = args[i + 1] ?? "";
            }
            store.set(key, { type: "hash", value: map, ttl: -1 });
            socket.write(encodeInt(Object.keys(map).length));
            break;
          }

          case "LRANGE": {
            const entry = store.get(args[1] ?? "");
            const list = entry && entry.type === "list" ? entry.value : [];
            socket.write(encodeArray(list.map((v) => encodeBulk(v))));
            break;
          }

          case "RPUSH": {
            const key = args[1] ?? "";
            const vals = args.slice(2);
            store.set(key, { type: "list", value: vals, ttl: -1 });
            socket.write(encodeInt(vals.length));
            break;
          }

          case "SMEMBERS": {
            const entry = store.get(args[1] ?? "");
            const members =
              entry && entry.type === "set" ? [...entry.value] : [];
            socket.write(encodeArray(members.map((v) => encodeBulk(v))));
            break;
          }

          case "SADD": {
            const key = args[1] ?? "";
            const set = new Set(args.slice(2));
            store.set(key, { type: "set", value: set, ttl: -1 });
            socket.write(encodeInt(set.size));
            break;
          }

          case "ZRANGE": {
            const entry = store.get(args[1] ?? "");
            const flat: string[] = [];
            if (entry && entry.type === "zset") {
              for (const item of entry.value) {
                flat.push(
                  encodeBulk(item.member),
                  encodeBulk(String(item.score)),
                );
              }
            }
            socket.write(encodeArray(flat));
            break;
          }

          case "ZADD": {
            const key = args[1] ?? "";
            const items: { member: string; score: number }[] = [];
            for (let i = 2; i + 1 < args.length; i += 2) {
              items.push({
                score: Number.parseFloat(args[i] ?? "0"),
                member: args[i + 1] ?? "",
              });
            }
            store.set(key, { type: "zset", value: items, ttl: -1 });
            socket.write(encodeInt(items.length));
            break;
          }

          case "XRANGE": {
            const entry = store.get(args[1] ?? "");
            const rows: string[] = [];
            if (entry && entry.type === "stream") {
              for (const item of entry.value) {
                const kv: string[] = [];
                for (const [k, v] of Object.entries(item.fields)) {
                  kv.push(encodeBulk(k), encodeBulk(v));
                }
                rows.push(encodeArray([encodeBulk(item.id), encodeArray(kv)]));
              }
            }
            socket.write(encodeArray(rows));
            break;
          }

          default:
            socket.write(encodeError(`ERR unknown command '${cmd}'`));
        }
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Failed to bind mock RESP server");
  }

  return {
    host: "127.0.0.1",
    port: addr.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function createStubRespClient(overrides?: Partial<RespClient>): {
  client: RespClient;
  getCloseCount: () => number;
} {
  let closeCount = 0;
  const client: RespClient = {
    async send() {
      return "OK";
    },
    async auth() {},
    async ping() {
      return "PONG";
    },
    async scan() {
      return { cursor: "0", keys: [] };
    },
    async type() {
      return "none";
    },
    async ttl() {
      return -2;
    },
    async get() {
      return null;
    },
    async set() {},
    async del() {
      return 0;
    },
    async hgetall() {
      return {};
    },
    async hset() {
      return 0;
    },
    async lrange() {
      return [];
    },
    async rpush() {
      return 0;
    },
    async smembers() {
      return [];
    },
    async sadd() {
      return 0;
    },
    async zrangeWithScores() {
      return [];
    },
    async zadd() {
      return 0;
    },
    async xrange() {
      return [];
    },
    async dbsize() {
      return 0;
    },
    async info() {
      return "valkey_version:8.1.0\r\n";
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

  it("connects and closes client via component middleware and maps PluginError via createTestCaller", async () => {
    const prevFactory = resp.getClientFactory();
    const stub = createStubRespClient({
      async dbsize() {
        return 7;
      },
    });
    let receivedHost = "";
    let receivedPort = 0;

    resp.setClientFactory(async (args) => {
      receivedHost = args.host;
      receivedPort = args.port;
      return stub.client;
    });

    try {
      const caller = createTestCaller(plugin, {
        project: "acme",
        environment: "prod",
        namespace: "acme-prod",
        component: "cache",
        componentType: "valkey",
        outputs: {
          VALKEY_HOST: "cache.acme-prod.svc",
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

      // Auth failure from factory maps to PluginError("UNAUTHORIZED")
      resp.setClientFactory(async () => {
        throw new RespError("WRONGPASS invalid password");
      });
      await assert.rejects(
        () => caller.stats(),
        (err: unknown) =>
          err instanceof PluginError && err.code === "UNAUTHORIZED",
      );
    } finally {
      resp.setClientFactory(prevFactory);
    }
  });

  it("runs scanKeys, getKey across all RESP types, setKey, deleteKey, and stats over ConnectRPC", async () => {
    const password = "valkey-test-password";
    const mockResp = await startMockRespServer(password);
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
          VALKEY_HOST: mockResp.host,
          VALKEY_PORT: String(mockResp.port),
          VALKEY_PASSWORD: password,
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

      // 5. setKey (string with TTL) and read back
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
      await server.close();
      await mockResp.close();
    }
  });
});
