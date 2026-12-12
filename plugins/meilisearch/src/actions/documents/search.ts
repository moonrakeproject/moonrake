import { z } from "zod";
import { meilisearch } from "../../component.ts";

export const search = meilisearch.query
  .role("viewer")
  .displayName("Search Index")
  .description("Run a full-text search query against a Meilisearch index")
  .input(
    z.object({
      indexUid: z.string().min(1),
      query: z.string().default(""),
      filter: z.string().optional(),
      facets: z.array(z.string()).optional(),
      sort: z.array(z.string()).optional(),
      limit: z.number().int().min(1).max(1000).default(20),
      offset: z.number().int().min(0).default(0),
    }),
  )
  .output(
    z.object({
      hits: z.array(z.record(z.string(), z.unknown())),
      query: z.string(),
      processingTimeMs: z.number(),
      limit: z.number(),
      offset: z.number(),
      estimatedTotalHits: z.number(),
      facetDistribution: z
        .record(z.string(), z.record(z.string(), z.number()))
        .optional(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    const res = await ctx.meili.search({
      indexUid: input.indexUid,
      query: input.query,
      filter: input.filter,
      facets: input.facets,
      sort: input.sort,
      limit: input.limit,
      offset: input.offset,
    });
    return {
      hits: [...res.hits],
      query: res.query,
      processingTimeMs: res.processingTimeMs,
      limit: res.limit,
      offset: res.offset,
      estimatedTotalHits: res.estimatedTotalHits,
      ...(res.facetDistribution !== undefined
        ? { facetDistribution: res.facetDistribution }
        : {}),
    };
  });
