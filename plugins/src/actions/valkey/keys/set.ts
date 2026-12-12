import { PluginError } from "@moonrake/plugin";
import { z } from "zod";
import { valkey } from "../../../components/valkey/index.ts";

export const set = valkey.mutation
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
        if (input.ttlSeconds !== undefined) {
          await ctx.redis.set(input.key, strVal, "EX", input.ttlSeconds);
        } else {
          await ctx.redis.set(input.key, strVal);
        }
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
        await ctx.redis.del(input.key);
        if (Object.keys(entries).length > 0) {
          await ctx.redis.hset(input.key, entries);
        }
        if (input.ttlSeconds !== undefined) {
          await ctx.redis.expire(input.key, input.ttlSeconds);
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
        await ctx.redis.del(input.key);
        if (items.length > 0) {
          await ctx.redis.rpush(input.key, ...items);
        }
        if (input.ttlSeconds !== undefined) {
          await ctx.redis.expire(input.key, input.ttlSeconds);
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
        await ctx.redis.del(input.key);
        if (members.length > 0) {
          await ctx.redis.sadd(input.key, ...members);
        }
        if (input.ttlSeconds !== undefined) {
          await ctx.redis.expire(input.key, input.ttlSeconds);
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
        const flat: (string | number)[] = [];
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
          flat.push(rawScore, rawMember);
        }
        await ctx.redis.del(input.key);
        if (flat.length > 0) {
          await ctx.redis.zadd(input.key, ...flat);
        }
        if (input.ttlSeconds !== undefined) {
          await ctx.redis.expire(input.key, input.ttlSeconds);
        }
        break;
      }
    }
    return { key: input.key, type: input.type, ok: true };
  });
