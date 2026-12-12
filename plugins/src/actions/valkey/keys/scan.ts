import { z } from "zod";
import { valkey } from "../../../components/valkey/index.ts";

export const scan = valkey.query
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
    const [cursor, rawKeys] = await ctx.redis.scan(
      input.cursor,
      "MATCH",
      input.pattern,
      "COUNT",
      input.count,
    );
    const keys = await Promise.all(
      rawKeys.map(async (key) => {
        const [type, ttl] = await Promise.all([
          ctx.redis.type(key),
          ctx.redis.ttl(key),
        ]);
        return { key, type, ttl };
      }),
    );
    return { cursor, keys };
  });
