import { z } from "zod";
import { seaweedfs } from "../../component.ts";
import { bucketNameSchema } from "../schemas.ts";

export const deleteObject = seaweedfs.mutation
  .role("editor")
  .displayName("Delete Object")
  .description("Delete an object from an S3 bucket")
  .input(
    z.object({
      bucket: bucketNameSchema,
      key: z.string().min(1),
    }),
  )
  .output(
    z.object({
      bucket: z.string(),
      key: z.string(),
      deleted: z.boolean(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    return ctx.s3.deleteObject({
      bucket: input.bucket,
      key: input.key,
    });
  });
