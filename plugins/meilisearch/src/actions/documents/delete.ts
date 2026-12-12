import { z } from "zod";
import { meilisearch } from "../../component.ts";
import { taskInfoSchema } from "../schemas.ts";

export const deleteDocument = meilisearch.mutation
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
    return ctx.meili.deleteDocument({
      indexUid: input.indexUid,
      documentId: input.documentId,
    });
  });
