import { z } from "zod";
import { valkey } from "../../component.ts";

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
