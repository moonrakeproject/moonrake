import { PluginError } from "@moonrake/plugin";
import { Redis } from "ioredis";

export interface ValkeyStreamEntry {
  readonly id: string;
  readonly fields: Readonly<Record<string, string>>;
}

export interface ValkeyZSetMember {
  readonly member: string;
  readonly score: number;
}

export interface ValkeyScanResult {
  readonly cursor: string;
  readonly keys: readonly string[];
}

export interface ValkeyScanArgs {
  readonly cursor?: string;
  readonly pattern?: string;
  readonly count?: number;
}

export interface ValkeySetArgs {
  readonly key: string;
  readonly value: string;
  readonly ttlSeconds?: number;
}

export interface CreateValkeyClientArgs {
  readonly host: string;
  readonly port: number;
  readonly password?: string;
  readonly connectTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
}

export interface ValkeyClient {
  readonly ping: () => Promise<string>;
  readonly scan: (args?: ValkeyScanArgs) => Promise<ValkeyScanResult>;
  readonly type: (key: string) => Promise<string>;
  readonly ttl: (key: string) => Promise<number>;
  readonly get: (key: string) => Promise<string | null>;
  readonly set: (args: ValkeySetArgs) => Promise<void>;
  readonly expire: (key: string, ttlSeconds: number) => Promise<number>;
  readonly del: (keys: readonly string[]) => Promise<number>;
  readonly hgetall: (key: string) => Promise<Record<string, string>>;
  readonly hset: (
    key: string,
    entries: Readonly<Record<string, string>>,
  ) => Promise<number>;
  readonly lrange: (
    key: string,
    start?: number,
    stop?: number,
  ) => Promise<readonly string[]>;
  readonly rpush: (key: string, values: readonly string[]) => Promise<number>;
  readonly smembers: (key: string) => Promise<readonly string[]>;
  readonly sadd: (key: string, members: readonly string[]) => Promise<number>;
  readonly zrangeWithScores: (
    key: string,
    start?: number,
    stop?: number,
  ) => Promise<readonly ValkeyZSetMember[]>;
  readonly zadd: (
    key: string,
    members: readonly ValkeyZSetMember[],
  ) => Promise<number>;
  readonly xrange: (
    key: string,
    start?: string,
    end?: string,
    count?: number,
  ) => Promise<readonly ValkeyStreamEntry[]>;
  readonly dbsize: () => Promise<number>;
  readonly info: (section?: string) => Promise<string>;
  readonly close: () => Promise<void>;
}

export type ValkeyClientFactory = (
  args: CreateValkeyClientArgs,
) => Promise<ValkeyClient>;

function toPluginError(err: unknown): PluginError {
  if (err instanceof PluginError) {
    return err;
  }
  const message = err instanceof Error ? err.message : "";
  const upper = message.toUpperCase();
  if (upper.includes("WRONGPASS") || upper.includes("NOAUTH")) {
    return new PluginError("UNAUTHORIZED", message, { cause: err });
  }
  if (
    upper.includes("LOADING") ||
    upper.includes("TIMED OUT") ||
    upper.includes("CONNECTION IS CLOSED")
  ) {
    return new PluginError("UNAVAILABLE", message, { cause: err });
  }
  if (err instanceof Error && err.name === "ReplyError") {
    return new PluginError("BAD_REQUEST", message, { cause: err });
  }
  return PluginError.fromError(err, "Valkey request failed");
}

async function createClient(
  args: CreateValkeyClientArgs,
): Promise<ValkeyClient> {
  const redis = new Redis({
    host: args.host,
    port: args.port,
    password: args.password,
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: args.connectTimeoutMs ?? 5000,
    commandTimeout: args.commandTimeoutMs ?? 10000,
    retryStrategy: () => null,
  });

  // Prevent unhandled EventEmitter 'error' crashes and preserve the underlying
  // error (e.g. WRONGPASS / ECONNREFUSED) when ioredis closes during connect().
  let connecting = true;
  let connectError: unknown;
  redis.on("error", (err) => {
    if (connecting && connectError === undefined) {
      connectError = err;
    }
  });

  try {
    await redis.connect();
  } catch (err) {
    redis.disconnect();
    throw connectError ?? err;
  } finally {
    connecting = false;
  }

  let closed = false;

  return {
    async ping() {
      return await redis.ping();
    },

    async scan(scanArgs: ValkeyScanArgs = {}) {
      const cursor = scanArgs.cursor ?? "0";
      const pattern = scanArgs.pattern ?? "*";
      const count = scanArgs.count ?? 50;
      const [nextCursor, keys] = await redis.scan(
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        count,
      );
      return { cursor: nextCursor, keys };
    },

    async type(key: string) {
      return await redis.type(key);
    },

    async ttl(key: string) {
      return await redis.ttl(key);
    },

    async get(key: string) {
      return await redis.get(key);
    },

    async set(setArgs: ValkeySetArgs) {
      if (setArgs.ttlSeconds !== undefined && setArgs.ttlSeconds > 0) {
        await redis.set(setArgs.key, setArgs.value, "EX", setArgs.ttlSeconds);
      } else {
        await redis.set(setArgs.key, setArgs.value);
      }
    },

    async expire(key: string, ttlSeconds: number) {
      return await redis.expire(key, ttlSeconds);
    },

    async del(keys: readonly string[]) {
      if (keys.length === 0) {
        return 0;
      }
      return await redis.del(...keys);
    },

    async hgetall(key: string) {
      return await redis.hgetall(key);
    },

    async hset(key: string, entries: Readonly<Record<string, string>>) {
      const flat: string[] = [];
      for (const [field, value] of Object.entries(entries)) {
        flat.push(field, value);
      }
      if (flat.length === 0) {
        return 0;
      }
      return await redis.hset(key, ...flat);
    },

    async lrange(key: string, start = 0, stop = 199) {
      return await redis.lrange(key, start, stop);
    },

    async rpush(key: string, values: readonly string[]) {
      if (values.length === 0) {
        return 0;
      }
      return await redis.rpush(key, ...values);
    },

    async smembers(key: string) {
      return await redis.smembers(key);
    },

    async sadd(key: string, members: readonly string[]) {
      if (members.length === 0) {
        return 0;
      }
      return await redis.sadd(key, ...members);
    },

    async zrangeWithScores(key: string, start = 0, stop = 199) {
      const reply = await redis.zrange(key, start, stop, "WITHSCORES");
      const out: ValkeyZSetMember[] = [];
      for (let i = 0; i + 1 < reply.length; i += 2) {
        const member = reply[i];
        const rawScore = reply[i + 1];
        if (member !== undefined && rawScore !== undefined) {
          const parsed = Number(rawScore);
          out.push({
            member,
            score: Number.isFinite(parsed) ? parsed : 0,
          });
        }
      }
      return out;
    },

    async zadd(key: string, members: readonly ValkeyZSetMember[]) {
      if (members.length === 0) {
        return 0;
      }
      const flat: (string | number)[] = [];
      for (const item of members) {
        flat.push(item.score, item.member);
      }
      const added = await redis.zadd(key, ...flat);
      if (typeof added === "number") {
        return added;
      }
      const parsed = Number(added);
      return Number.isFinite(parsed) ? parsed : 0;
    },

    async xrange(key: string, start = "-", end = "+", count = 100) {
      const reply = await redis.xrange(key, start, end, "COUNT", count);
      const out: ValkeyStreamEntry[] = [];
      for (const [id, rawFields] of reply) {
        const fields: Record<string, string> = {};
        for (let i = 0; i + 1 < rawFields.length; i += 2) {
          const field = rawFields[i];
          const value = rawFields[i + 1];
          if (field !== undefined && value !== undefined) {
            fields[field] = value;
          }
        }
        out.push({ id, fields });
      }
      return out;
    },

    async dbsize() {
      return await redis.dbsize();
    },

    async info(section?: string) {
      return section !== undefined && section.length > 0
        ? await redis.info(section)
        : await redis.info();
    },

    async close() {
      if (closed) {
        return;
      }
      closed = true;
      try {
        if (redis.status === "ready" || redis.status === "connect") {
          await redis.quit();
        } else {
          redis.disconnect();
        }
      } catch {
        redis.disconnect();
      }
    },
  };
}

let clientFactory: ValkeyClientFactory = createClient;

function setClientFactory(factory: ValkeyClientFactory): void {
  clientFactory = factory;
}

function resetClientFactory(): void {
  clientFactory = createClient;
}

function getClientFactory(): ValkeyClientFactory {
  return clientFactory;
}

export const valkeyClient = {
  createClient,
  setClientFactory,
  resetClientFactory,
  getClientFactory,
  toPluginError,
};
