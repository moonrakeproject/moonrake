import { z } from "zod";
import { meilisearch } from "../../../components/meilisearch/index.ts";
import { taskInfoSchema, toTaskInfo } from "../schemas.ts";

export const add = meilisearch.mutation
  .role("editor")
  .displayName("Add Documents")
  .description("Add or update JSON documents in a Meilisearch index")
  .input(
    z.object({
      indexUid: z.string().min(1),
      documents: z.array(z.record(z.string(), z.unknown())).min(1),
      primaryKey: z.string().min(1).optional(),
    }),
  )
  .output(taskInfoSchema)
  .handler(async ({ ctx, input }) => {
    const primaryKey = input.primaryKey?.trim();
    const task = await ctx.meili
      .index<Record<string, unknown>>(input.indexUid)
      .addDocuments(
        [...input.documents],
        primaryKey ? { primaryKey } : undefined,
      );
    return toTaskInfo(task);
  });
