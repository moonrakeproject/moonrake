import { z } from "zod";
import { valkey } from "../../component.ts";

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
