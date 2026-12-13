import { PluginError } from "@moonrake/plugin";
import { z } from "zod";
import { kv } from "../../../components/kv/index.ts";

export type KvKeyType = "string" | "hash" | "list" | "set" | "zset";

export type KvTransactionResult = [error: Error | null, result: unknown];

export interface KvTransactionLike {
  del(key: string): KvTransactionLike;
  hset(key: string, entries: Record<string, string>): KvTransactionLike;
  rpush(key: string, ...items: string[]): KvTransactionLike;
  sadd(key: string, ...members: string[]): KvTransactionLike;
  zadd(key: string, ...args: (string | number)[]): KvTransactionLike;
  expire(key: string, seconds: number): KvTransactionLike;
  exec(): Promise<KvTransactionResult[] | null>;
}

export interface KvRedisLike {
  set(key: string, value: string): Promise<unknown>;
  set(
    key: string,
    value: string,
    expiryMode: "EX",
    seconds: number,
  ): Promise<unknown>;
  multi(): KvTransactionLike;
}

export interface SetKeyArgs {
  readonly redis: KvRedisLike;
  readonly key: string;
  readonly type: KvKeyType;
  readonly value: unknown;
  readonly ttlSeconds?: number;
}

export interface SetKeyResult {
  readonly key: string;
  readonly type: KvKeyType;
  readonly ok: true;
}

export async function execTransaction(tx: KvTransactionLike): Promise<void> {
  const results = await tx.exec();
  if (results === null) {
    throw new PluginError("INTERNAL", "Redis transaction aborted");
  }
  const failed = results.find(([err]) => err !== null);
  if (failed?.[0]) {
    throw failed[0];
  }
}

export async function setKey(args: SetKeyArgs): Promise<SetKeyResult> {
  const { redis, key, type, value, ttlSeconds } = args;
  switch (type) {
    case "string": {
      const strVal =
        typeof value === "string" ? value : JSON.stringify(value ?? "");
      if (ttlSeconds !== undefined) {
        await redis.set(key, strVal, "EX", ttlSeconds);
      } else {
        await redis.set(key, strVal);
      }
      break;
    }
    case "hash": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new PluginError(
          "BAD_REQUEST",
          "Hash value must be a JSON object of field/value pairs",
        );
      }
      const entries: Record<string, string> = {};
      for (const [k, v] of Object.entries(value)) {
        entries[k] = typeof v === "string" ? v : JSON.stringify(v);
      }
      const tx = redis.multi().del(key);
      if (Object.keys(entries).length > 0) {
        tx.hset(key, entries);
        if (ttlSeconds !== undefined) {
          tx.expire(key, ttlSeconds);
        }
      }
      await execTransaction(tx);
      break;
    }
    case "list": {
      if (!Array.isArray(value)) {
        throw new PluginError("BAD_REQUEST", "List value must be a JSON array");
      }
      const items = value.map((v) =>
        typeof v === "string" ? v : JSON.stringify(v),
      );
      const tx = redis.multi().del(key);
      if (items.length > 0) {
        tx.rpush(key, ...items);
        if (ttlSeconds !== undefined) {
          tx.expire(key, ttlSeconds);
        }
      }
      await execTransaction(tx);
      break;
    }
    case "set": {
      if (!Array.isArray(value)) {
        throw new PluginError("BAD_REQUEST", "Set value must be a JSON array");
      }
      const members = value.map((v) =>
        typeof v === "string" ? v : JSON.stringify(v),
      );
      const tx = redis.multi().del(key);
      if (members.length > 0) {
        tx.sadd(key, ...members);
        if (ttlSeconds !== undefined) {
          tx.expire(key, ttlSeconds);
        }
      }
      await execTransaction(tx);
      break;
    }
    case "zset": {
      if (!Array.isArray(value)) {
        throw new PluginError(
          "BAD_REQUEST",
          "Sorted set value must be an array of { member, score } objects",
        );
      }
      const flat: (string | number)[] = [];
      for (const item of value) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          throw new PluginError(
            "BAD_REQUEST",
            "Each zset item must be an object with member and score",
          );
        }
        const map = new Map(Object.entries(item));
        const rawMember = map.get("member");
        const rawScore = map.get("score");
        if (typeof rawMember !== "string" || typeof rawScore !== "number") {
          throw new PluginError(
            "BAD_REQUEST",
            "Each zset item requires string member and numeric score",
          );
        }
        flat.push(rawScore, rawMember);
      }
      const tx = redis.multi().del(key);
      if (flat.length > 0) {
        tx.zadd(key, ...flat);
        if (ttlSeconds !== undefined) {
          tx.expire(key, ttlSeconds);
        }
      }
      await execTransaction(tx);
      break;
    }
  }
  return { key, type, ok: true };
}

export const set = kv.mutation
  .role("editor")
  .displayName("Set Key")
  .description("Create or overwrite a key with an optional TTL")
  .input(
    z.object({
      key: z.string().min(1),
      type: z.enum(["string", "hash", "list", "set", "zset"]).default("string"),
      value: z.unknown(),
      ttlSeconds: z.number().int().min(1).optional(),
    }),
  )
  .output(
    z.object({
      key: z.string(),
      type: z.string(),
      ok: z.boolean(),
    }),
  )
  .handler(async ({ ctx, input }) =>
    setKey({
      redis: ctx.redis,
      key: input.key,
      type: input.type,
      value: input.value,
      ttlSeconds: input.ttlSeconds,
    }),
  );
