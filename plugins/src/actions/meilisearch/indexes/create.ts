import { z } from "zod";
import { meilisearch } from "../../../components/meilisearch/index.ts";
import { taskInfoSchema, toTaskInfo } from "../schemas.ts";

export const create = meilisearch.mutation
  .role("editor")
  .displayName("Create Index")
  .description("Create a new Meilisearch index")
  .input(
    z.object({
      uid: z
        .string()
        .min(1)
        .regex(
          /^[a-zA-Z0-9_-]+$/,
          "Index UID may only contain letters, numbers, hyphens, and underscores",
        ),
      primaryKey: z.string().min(1).optional(),
    }),
  )
  .output(taskInfoSchema)
  .handler(async ({ ctx, input }) => {
    const primaryKey = input.primaryKey?.trim();
    const task = await ctx.meili.createIndex(
      input.uid,
      primaryKey ? { primaryKey } : undefined,
    );
    return toTaskInfo(task);
  });
