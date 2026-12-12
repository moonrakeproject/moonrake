import { z } from "zod";
import { meilisearch } from "../../component.ts";

export const getSettings = meilisearch.query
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
    const indexSettings = await ctx.meili.getSettings({
      indexUid: input.indexUid,
    });
    return {
      indexUid: input.indexUid,
      settings: indexSettings,
    };
  });
