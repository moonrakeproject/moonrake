import { z } from "zod";
import { meilisearch } from "../../../components/meilisearch/index.ts";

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
    const filter = input.filter?.trim();
    const raw = await ctx.meili
      .index<Record<string, unknown>>(input.indexUid)
      .search(
        input.query,
        {
          ...(filter ? { filter } : {}),
          ...(input.facets?.length ? { facets: [...input.facets] } : {}),
          ...(input.sort?.length ? { sort: [...input.sort] } : {}),
          limit: input.limit,
          offset: input.offset,
        },
        { signal: ctx.signal },
      );
    return {
      hits: raw.hits.map((hit) => Object.fromEntries(Object.entries(hit))),
      query: raw.query,
      processingTimeMs: raw.processingTimeMs,
      limit: raw.limit ?? input.limit,
      offset: raw.offset ?? input.offset,
      estimatedTotalHits: raw.estimatedTotalHits ?? raw.hits.length,
      ...(raw.facetDistribution !== undefined
        ? { facetDistribution: raw.facetDistribution }
        : {}),
    };
  });
