import { z } from "zod";
import { seaweedfs } from "../../component.ts";
import { bucketNameSchema } from "../schemas.ts";

export const deleteBucket = seaweedfs.mutation
  .role("editor")
  .displayName("Delete Bucket")
  .description("Delete an empty S3 bucket")
  .input(
    z.object({
      bucket: bucketNameSchema,
    }),
  )
  .output(
    z.object({
      bucket: z.string(),
      deleted: z.boolean(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    return ctx.s3.deleteBucket({ bucket: input.bucket });
  });
