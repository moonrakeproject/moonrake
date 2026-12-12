import { z } from "zod";
import { meilisearch } from "../../component.ts";
import { taskInfoSchema } from "../schemas.ts";

export const createIndex = meilisearch.mutation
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
    return ctx.meili.createIndex({
      uid: input.uid,
      primaryKey: input.primaryKey,
    });
  });
