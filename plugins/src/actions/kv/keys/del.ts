import { z } from "zod";
import { kv } from "../../../components/kv/index.ts";

export const del = kv.mutation
  .role("editor")
  .displayName("Delete Key")
  .description("Delete one or more keys from the key-value store")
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
    const deleted = await ctx.redis.del(...input.keys);
    return { deleted };
  });
