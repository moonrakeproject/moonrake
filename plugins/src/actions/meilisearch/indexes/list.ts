import { z } from "zod";
import { meilisearch } from "../../../components/meilisearch/index.ts";

export const list = meilisearch.query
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
    const raw = await ctx.meili.getRawIndexes({
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.offset !== undefined ? { offset: input.offset } : {}),
    });
    const results = raw.results.map((idx) => ({
      uid: idx.uid,
      primaryKey: idx.primaryKey ?? null,
      createdAt: idx.createdAt,
      updatedAt: idx.updatedAt,
    }));
    return {
      results,
      offset: raw.offset ?? input.offset ?? 0,
      limit: raw.limit ?? input.limit ?? results.length,
      total: raw.total,
    };
  });
