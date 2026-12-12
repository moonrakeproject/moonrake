import { z } from "zod";
import { meilisearch } from "../../../components/meilisearch/index.ts";

export const settings = meilisearch.query
  .role("viewer")
  .displayName("Get Index Settings")
  .description("Inspect configuration settings for a Meilisearch index")
  .input(
    z.object({
      indexUid: z.string().min(1),
    }),
  )
  .output(
    z.object({
      indexUid: z.string(),
      settings: z.record(z.string(), z.unknown()),
    }),
  )
  .handler(async ({ ctx, input }) => {
    const raw = await ctx.meili.index(input.indexUid).getSettings();
    return {
      indexUid: input.indexUid,
      settings: Object.fromEntries(Object.entries(raw)),
    };
  });
