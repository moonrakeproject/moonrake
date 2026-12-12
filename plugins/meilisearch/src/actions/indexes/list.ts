import { z } from "zod";
import { meilisearch } from "../../component.ts";

export const listIndexes = meilisearch.query
  .role("viewer")
  .displayName("List Indexes")
  .description("List search indexes in the Meilisearch instance")
  .input(
    z
      .object({
        limit: z.number().int().min(1).max(1000).optional(),
        offset: z.number().int().min(0).optional(),
      })
      .default({}),
  )
  .output(
    z.object({
      results: z.array(
        z.object({
          uid: z.string(),
          primaryKey: z.string().nullable(),
          createdAt: z.string(),
          updatedAt: z.string(),
        }),
      ),
      offset: z.number(),
      limit: z.number(),
      total: z.number(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    const res = await ctx.meili.listIndexes({
      limit: input.limit,
      offset: input.offset,
    });
    return {
      results: [...res.results],
      offset: res.offset,
      limit: res.limit,
      total: res.total,
    };
  });
