import { z } from "zod";
import { seaweedfs } from "../../component.ts";
import { bucketNameSchema } from "../schemas.ts";

export const createBucket = seaweedfs.mutation
  .role("editor")
  .displayName("Create Bucket")
  .description("Create a new S3 bucket")
  .input(
    z.object({
      bucket: bucketNameSchema,
    }),
  )
  .output(
    z.object({
      bucket: z.string(),
      created: z.boolean(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    return ctx.s3.createBucket({ bucket: input.bucket });
  });
