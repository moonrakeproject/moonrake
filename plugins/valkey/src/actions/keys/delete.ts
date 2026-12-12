import { z } from "zod";
import { valkey } from "../../component.ts";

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
