import { PluginError } from "@moonrake/plugin";
import { z } from "zod";
import { valkey } from "../component.ts";

export const scanKeys = valkey.query
  .role("viewer")
  .displayName("Scan Keys")
  .description("Scan keys matching a glob pattern with cursor pagination")
  .input(
    z.object({
      pattern: z.string().default("*"),
      cursor: z.string().default("0"),
      count: z.number().int().min(1).max(500).default(50),
    }),
  )
  .output(
    z.object({
      cursor: z.string(),
      keys: z.array(
        z.object({
          key: z.string(),
          type: z.string(),
          ttl: z.number().int(),
        }),
      ),
    }),
  )
  .handler(async ({ ctx, input }) => {
    const scanRes = await ctx.valkey.scan({
      cursor: input.cursor,
      pattern: input.pattern,
      count: input.count,
    });
    const keys: { key: string; type: string; ttl: number }[] = [];
    for (const key of scanRes.keys) {
      const [keyType, ttl] = await Promise.all([
        ctx.valkey.type(key),
        ctx.valkey.ttl(key),
      ]);
      keys.push({ key, type: keyType, ttl });
    }
    return {
      cursor: scanRes.cursor,
      keys,
    };
  });

export const getKey = valkey.query
  .role("viewer")
  .displayName("Get Key")
  .description(
    "Inspect a key's type, TTL, and value (string, hash, list, set, zset, stream)",
  )
  .input(
    z.object({
      key: z.string().min(1),
    }),
  )
  .output(
    z.object({
      key: z.string(),
      exists: z.boolean(),
      type: z.string(),
      ttl: z.number().int(),
      value: z.unknown(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    const keyType = await ctx.valkey.type(input.key);
    if (keyType === "none") {
      return {
        key: input.key,
        exists: false,
        type: "none",
        ttl: -2,
        value: null,
      };
    }
    const ttl = await ctx.valkey.ttl(input.key);
    let value: unknown = null;
    switch (keyType) {
      case "string":
        value = await ctx.valkey.get(input.key);
        break;
      case "hash":
        value = await ctx.valkey.hgetall(input.key);
        break;
      case "list":
        value = await ctx.valkey.lrange(input.key, 0, 199);
        break;
      case "set":
        value = await ctx.valkey.smembers(input.key);
        break;
      case "zset":
        value = await ctx.valkey.zrangeWithScores(input.key, 0, 199);
        break;
      case "stream":
        value = await ctx.valkey.xrange(input.key, "-", "+", 100);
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

export const setKey = valkey.mutation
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
  .handler(async ({ ctx, input }) => {
    switch (input.type) {
      case "string": {
        const strVal =
          typeof input.value === "string"
            ? input.value
            : JSON.stringify(input.value ?? "");
        await ctx.valkey.set({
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
          throw new PluginError(
            "BAD_REQUEST",
            "Hash value must be a JSON object of field/value pairs",
          );
        }
        const entries: Record<string, string> = {};
        for (const [k, v] of Object.entries(input.value)) {
          entries[k] = typeof v === "string" ? v : JSON.stringify(v);
        }
        await ctx.valkey.del([input.key]);
        await ctx.valkey.hset(input.key, entries);
        if (input.ttlSeconds !== undefined) {
          await ctx.valkey.send("EXPIRE", input.key, String(input.ttlSeconds));
        }
        break;
      }
      case "list": {
        if (!Array.isArray(input.value)) {
          throw new PluginError(
            "BAD_REQUEST",
            "List value must be a JSON array",
          );
        }
        const items = input.value.map((v) =>
          typeof v === "string" ? v : JSON.stringify(v),
        );
        await ctx.valkey.del([input.key]);
        await ctx.valkey.rpush(input.key, items);
        if (input.ttlSeconds !== undefined) {
          await ctx.valkey.send("EXPIRE", input.key, String(input.ttlSeconds));
        }
        break;
      }
      case "set": {
        if (!Array.isArray(input.value)) {
          throw new PluginError(
            "BAD_REQUEST",
            "Set value must be a JSON array",
          );
        }
        const members = input.value.map((v) =>
          typeof v === "string" ? v : JSON.stringify(v),
        );
        await ctx.valkey.del([input.key]);
        await ctx.valkey.sadd(input.key, members);
        if (input.ttlSeconds !== undefined) {
          await ctx.valkey.send("EXPIRE", input.key, String(input.ttlSeconds));
        }
        break;
      }
      case "zset": {
        if (!Array.isArray(input.value)) {
          throw new PluginError(
            "BAD_REQUEST",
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
          members.push({ member: rawMember, score: rawScore });
        }
        await ctx.valkey.del([input.key]);
        await ctx.valkey.zadd(input.key, members);
        if (input.ttlSeconds !== undefined) {
          await ctx.valkey.send("EXPIRE", input.key, String(input.ttlSeconds));
        }
        break;
      }
    }
    return { key: input.key, type: input.type, ok: true };
  });

export const deleteKey = valkey.mutation
  .role("editor")
  .displayName("Delete Key")
  .description("Delete one or more keys from Valkey")
  .input(
    z.object({
      keys: z.array(z.string().min(1)).min(1),
    }),
  )
  .output(
    z.object({
      deleted: z.number().int(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    const deleted = await ctx.valkey.del(input.keys);
    return { deleted };
  });
