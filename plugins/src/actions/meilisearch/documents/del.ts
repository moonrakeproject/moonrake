import { z } from "zod";
import { meilisearch } from "../../../components/meilisearch/index.ts";
import { taskInfoSchema, toTaskInfo } from "../schemas.ts";

export const del = meilisearch.mutation
  .role("editor")
  .displayName("Delete Document")
  .description("Delete a single document by ID from a Meilisearch index")
  .input(
    z.object({
      indexUid: z.string().min(1),
      documentId: z.string().min(1),
    }),
  )
  .output(taskInfoSchema)
  .handler(async ({ ctx, input }) => {
    const task = await ctx.meili
      .index(input.indexUid)
      .deleteDocument(input.documentId);
    return toTaskInfo(task);
  });
