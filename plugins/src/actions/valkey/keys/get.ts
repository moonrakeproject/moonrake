import { z } from "zod";
import { valkey } from "../../../components/valkey/index.ts";

export const get = valkey.query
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
    const keyType = await ctx.redis.type(input.key);
    if (keyType === "none") {
      return {
        key: input.key,
        exists: false,
        type: "none",
        ttl: -2,
        value: null,
      };
    }
    const ttl = await ctx.redis.ttl(input.key);
    let value: unknown = null;
    switch (keyType) {
      case "string":
        value = await ctx.redis.get(input.key);
        break;
      case "hash":
        value = await ctx.redis.hgetall(input.key);
        break;
      case "list":
        value = await ctx.redis.lrange(input.key, 0, 199);
        break;
      case "set":
        value = await ctx.redis.smembers(input.key);
        break;
      case "zset": {
        const reply = await ctx.redis.zrange(input.key, 0, 199, "WITHSCORES");
        const members: { member: string; score: number }[] = [];
        for (let i = 0; i + 1 < reply.length; i += 2) {
          const member = reply[i];
          const rawScore = reply[i + 1];
          if (member !== undefined && rawScore !== undefined) {
            const parsed = Number(rawScore);
            members.push({
              member,
              score: Number.isFinite(parsed) ? parsed : 0,
            });
          }
        }
        value = members;
        break;
      }
      case "stream": {
        const reply = await ctx.redis.xrange(input.key, "-", "+", "COUNT", 100);
        value = reply.map(([id, rawFields]) => {
          const fields: Record<string, string> = {};
          for (let i = 0; i + 1 < rawFields.length; i += 2) {
            const field = rawFields[i];
            const fieldValue = rawFields[i + 1];
            if (field !== undefined && fieldValue !== undefined) {
              fields[field] = fieldValue;
            }
          }
          return { id, fields };
        });
        break;
      }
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
