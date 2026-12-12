import {
  type ActionHandlerContext,
  defineAction,
  defineComponentType,
  defineOutput,
  definePanel,
  definePlugin,
  defineSettings,
} from "@moonrake/plugin";
import { z } from "zod";
import { type CreateRespClientArgs, resp } from "./resp.ts";

export const valkeySettings = defineSettings(
  z.object({
    version: z
      .enum(["8.1", "8.0", "7.2"])
      .default("8.1")
      .describe("Valkey container image major.minor version"),
    memoryMb: z
      .number()
      .int()
      .min(32)
      .max(65536)
      .default(256)
      .describe("Maximum memory limit in MiB"),
    maxmemoryPolicy: z
      .enum([
        "noeviction",
        "allkeys-lru",
        "volatile-lru",
        "allkeys-lfu",
        "volatile-lfu",
        "allkeys-random",
        "volatile-random",
        "volatile-ttl",
      ])
      .default("allkeys-lru")
      .describe("Eviction policy when maxmemory is reached"),
    persistence: z
      .enum(["none", "rdb", "aof"])
      .default("rdb")
      .describe("Data persistence mode"),
    storageSize: z
      .string()
      .default("1Gi")
      .describe("PersistentVolumeClaim size when persistence is enabled"),
    passwordSecretRef: z
      .string()
      .default("")
      .describe(
        "Optional existing Secret name (key: password) to use instead of auto-generating a password",
      ),
  }),
  {
    version: { widget: "select", group: "Engine", order: 1 },
    memoryMb: { widget: "number", group: "Resources", order: 2, unit: "MiB" },
    maxmemoryPolicy: { widget: "select", group: "Resources", order: 3 },
    persistence: { widget: "select", group: "Storage", order: 4 },
    storageSize: {
      widget: "text",
      group: "Storage",
      order: 5,
      placeholder: "1Gi",
    },
    passwordSecretRef: {
      widget: "text",
      group: "Security",
      order: 6,
      placeholder: "my-valkey-secret",
    },
  },
);

function connectionFromContext(
  ctx: ActionHandlerContext,
): CreateRespClientArgs {
  const host =
    ctx.outputs["VALKEY_HOST"] ??
    (ctx.component && ctx.namespace
      ? `${ctx.component}.${ctx.namespace}.svc`
      : "127.0.0.1");
  const rawPort = ctx.outputs["VALKEY_PORT"];
  const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : 6379;
  const port =
    Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 6379;
  const password = ctx.outputs["VALKEY_PASSWORD"] || undefined;
  return { host, port, password };
}

function parseInfoMetrics(rawInfo: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of rawInfo.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const colon = line.indexOf(":");
    if (colon === -1) {
      continue;
    }
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    if (key.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

const valkeyComponentType = defineComponentType({
  id: "valkey",
  displayName: "Valkey",
  description: "Managed in-memory Valkey (Redis-compatible) data store",
  schemaVersion: 1,
  settings: valkeySettings,
  chart: "charts/valkey",
  outputs: [
    defineOutput({
      name: "VALKEY_HOST",
      description: "Cluster-internal DNS hostname for Valkey",
      sensitive: false,
      source: "service:{{.instance}}:host",
    }),
    defineOutput({
      name: "VALKEY_PORT",
      description: "TCP port for Valkey",
      sensitive: false,
      source: "service:{{.instance}}:port",
    }),
    defineOutput({
      name: "VALKEY_PASSWORD",
      description: "Authentication password for Valkey",
      sensitive: true,
      source: "secret:{{.instance}}-auth:password",
    }),
    defineOutput({
      name: "VALKEY_URL",
      description: "Connection URI for Valkey clients",
      sensitive: true,
      source:
        "template:redis://:{{.outputs.VALKEY_PASSWORD}}@{{.outputs.VALKEY_HOST}}:{{.outputs.VALKEY_PORT}}",
    }),
    defineOutput({
      name: "REDIS_URL",
      description: "Redis-compatible connection URI alias",
      sensitive: true,
      source:
        "template:redis://:{{.outputs.VALKEY_PASSWORD}}@{{.outputs.VALKEY_HOST}}:{{.outputs.VALKEY_PORT}}",
    }),
  ],
});

const scanKeysAction = defineAction({
  id: "scan-keys",
  displayName: "Scan Keys",
  description: "Scan keys matching a glob pattern with cursor pagination",
  componentTypes: ["valkey"],
  role: "viewer",
  mutating: false,
  input: z.object({
    pattern: z.string().default("*"),
    cursor: z.string().default("0"),
    count: z.number().int().min(1).max(500).default(50),
  }),
  output: z.object({
    cursor: z.string(),
    keys: z.array(
      z.object({
        key: z.string(),
        type: z.string(),
        ttl: z.number().int(),
      }),
    ),
  }),
  handler: async (ctx, input) => {
    const conn = connectionFromContext(ctx);
    return resp.withClient(conn, async (client) => {
      const scanRes = await client.scan({
        cursor: input.cursor,
        pattern: input.pattern,
        count: input.count,
      });
      const keys: { key: string; type: string; ttl: number }[] = [];
      for (const key of scanRes.keys) {
        const [keyType, ttl] = await Promise.all([
          client.type(key),
          client.ttl(key),
        ]);
        keys.push({ key, type: keyType, ttl });
      }
      return {
        cursor: scanRes.cursor,
        keys,
      };
    });
  },
});

const getKeyAction = defineAction({
  id: "get-key",
  displayName: "Get Key",
  description:
    "Inspect a key's type, TTL, and value (string, hash, list, set, zset, stream)",
  componentTypes: ["valkey"],
  role: "viewer",
  mutating: false,
  input: z.object({
    key: z.string().min(1),
  }),
  output: z.object({
    key: z.string(),
    exists: z.boolean(),
    type: z.string(),
    ttl: z.number().int(),
    value: z.unknown(),
  }),
  handler: async (ctx, input) => {
    const conn = connectionFromContext(ctx);
    return resp.withClient(conn, async (client) => {
      const keyType = await client.type(input.key);
      if (keyType === "none") {
        return {
          key: input.key,
          exists: false,
          type: "none",
          ttl: -2,
          value: null,
        };
      }
      const ttl = await client.ttl(input.key);
      let value: unknown = null;
      switch (keyType) {
        case "string":
          value = await client.get(input.key);
          break;
        case "hash":
          value = await client.hgetall(input.key);
          break;
        case "list":
          value = await client.lrange(input.key, 0, 199);
          break;
        case "set":
          value = await client.smembers(input.key);
          break;
        case "zset":
          value = await client.zrangeWithScores(input.key, 0, 199);
          break;
        case "stream":
          value = await client.xrange(input.key, "-", "+", 100);
          break;
        default:
          value = null;
      }
      return {
        key: input.key,
        exists: true,
        type: keyType,
        ttl,
        value,
      };
    });
  },
});

const setKeyAction = defineAction({
  id: "set-key",
  displayName: "Set Key",
  description: "Create or overwrite a key with an optional TTL",
  componentTypes: ["valkey"],
  role: "editor",
  mutating: true,
  input: z.object({
    key: z.string().min(1),
    type: z.enum(["string", "hash", "list", "set", "zset"]).default("string"),
    value: z.unknown(),
    ttlSeconds: z.number().int().min(1).optional(),
  }),
  output: z.object({
    key: z.string(),
    type: z.string(),
    ok: z.boolean(),
  }),
  handler: async (ctx, input) => {
    const conn = connectionFromContext(ctx);
    return resp.withClient(conn, async (client) => {
      switch (input.type) {
        case "string": {
          const strVal =
            typeof input.value === "string"
              ? input.value
              : JSON.stringify(input.value ?? "");
          await client.set({
            key: input.key,
            value: strVal,
            ttlSeconds: input.ttlSeconds,
          });
          break;
        }
        case "hash": {
          if (
            typeof input.value !== "object" ||
            input.value === null ||
            Array.isArray(input.value)
          ) {
            throw new Error(
              "Hash value must be a JSON object of field/value pairs",
            );
          }
          const entries: Record<string, string> = {};
          for (const [k, v] of Object.entries(input.value)) {
            entries[k] = typeof v === "string" ? v : JSON.stringify(v);
          }
          await client.del([input.key]);
          await client.hset(input.key, entries);
          if (input.ttlSeconds !== undefined) {
            await client.send("EXPIRE", input.key, String(input.ttlSeconds));
          }
          break;
        }
        case "list": {
          if (!Array.isArray(input.value)) {
            throw new Error("List value must be a JSON array");
          }
          const items = input.value.map((v) =>
            typeof v === "string" ? v : JSON.stringify(v),
          );
          await client.del([input.key]);
          await client.rpush(input.key, items);
          if (input.ttlSeconds !== undefined) {
            await client.send("EXPIRE", input.key, String(input.ttlSeconds));
          }
          break;
        }
        case "set": {
          if (!Array.isArray(input.value)) {
            throw new Error("Set value must be a JSON array");
          }
          const members = input.value.map((v) =>
            typeof v === "string" ? v : JSON.stringify(v),
          );
          await client.del([input.key]);
          await client.sadd(input.key, members);
          if (input.ttlSeconds !== undefined) {
            await client.send("EXPIRE", input.key, String(input.ttlSeconds));
          }
          break;
        }
        case "zset": {
          if (!Array.isArray(input.value)) {
            throw new Error(
              "Sorted set value must be an array of { member, score } objects",
            );
          }
          const members: { member: string; score: number }[] = [];
          for (const item of input.value) {
            if (
              typeof item !== "object" ||
              item === null ||
              Array.isArray(item)
            ) {
              throw new Error(
                "Each zset item must be an object with member and score",
              );
            }
            const map = new Map(Object.entries(item));
            const rawMember = map.get("member");
            const rawScore = map.get("score");
            if (typeof rawMember !== "string" || typeof rawScore !== "number") {
              throw new Error(
                "Each zset item requires string member and numeric score",
              );
            }
            members.push({ member: rawMember, score: rawScore });
          }
          await client.del([input.key]);
          await client.zadd(input.key, members);
          if (input.ttlSeconds !== undefined) {
            await client.send("EXPIRE", input.key, String(input.ttlSeconds));
          }
          break;
        }
      }
      return { key: input.key, type: input.type, ok: true };
    });
  },
});

const deleteKeyAction = defineAction({
  id: "delete-key",
  displayName: "Delete Key",
  description: "Delete one or more keys from Valkey",
  componentTypes: ["valkey"],
  role: "editor",
  mutating: true,
  input: z.object({
    keys: z.array(z.string().min(1)).min(1),
  }),
  output: z.object({
    deleted: z.number().int(),
  }),
  handler: async (ctx, input) => {
    const conn = connectionFromContext(ctx);
    return resp.withClient(conn, async (client) => {
      const deleted = await client.del(input.keys);
      return { deleted };
    });
  },
});

const statsAction = defineAction({
  id: "stats",
  displayName: "Server Stats",
  description:
    "Fetch Valkey server health, memory, client, and keyspace metrics",
  componentTypes: ["valkey"],
  role: "viewer",
  mutating: false,
  input: z.object({}),
  output: z.object({
    pong: z.string(),
    dbSize: z.number().int(),
    version: z.string(),
    uptimeSeconds: z.number().int(),
    connectedClients: z.number().int(),
    usedMemoryHuman: z.string(),
    maxmemoryHuman: z.string(),
    keyspaceHits: z.number().int(),
    keyspaceMisses: z.number().int(),
  }),
  handler: async (ctx) => {
    const conn = connectionFromContext(ctx);
    return resp.withClient(conn, async (client) => {
      const [pong, dbSize, rawInfo] = await Promise.all([
        client.ping(),
        client.dbsize(),
        client.info(),
      ]);
      const info = parseInfoMetrics(rawInfo);
      const parseIntSafe = (val: string | undefined): number => {
        const parsed = val ? Number.parseInt(val, 10) : 0;
        return Number.isInteger(parsed) ? parsed : 0;
      };
      return {
        pong,
        dbSize,
        version: info["valkey_version"] ?? info["redis_version"] ?? "unknown",
        uptimeSeconds: parseIntSafe(info["uptime_in_seconds"]),
        connectedClients: parseIntSafe(info["connected_clients"]),
        usedMemoryHuman: info["used_memory_human"] ?? "0B",
        maxmemoryHuman: info["maxmemory_human"] ?? "unlimited",
        keyspaceHits: parseIntSafe(info["keyspace_hits"]),
        keyspaceMisses: parseIntSafe(info["keyspace_misses"]),
      };
    });
  },
});

const keysPanel = definePanel({
  id: "keys",
  title: "Key Browser",
  componentTypes: ["valkey"],
  entrypoint: "src/panels/keys.tsx",
  requiredAction: "scan-keys",
});

export const plugin = definePlugin({
  name: "valkey",
  displayName: "Valkey",
  description:
    "Managed Valkey in-memory data store with interactive key browser",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-valkey",
  backend: {
    chart: "charts/backend",
    port: 8080,
  },
  componentTypes: [valkeyComponentType],
  panels: [keysPanel],
  actions: [
    scanKeysAction,
    getKeyAction,
    setKeyAction,
    deleteKeyAction,
    statsAction,
  ],
  permissions: [],
});

export default plugin;
