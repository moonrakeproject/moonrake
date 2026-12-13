import { CreateBucketCommand } from "@aws-sdk/client-s3";
import { z } from "zod";
import { objectStorage } from "../../../components/object-storage/index.ts";
import { bucketNameSchema } from "../schemas.ts";

export const create = objectStorage.mutation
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
    await ctx.s3.send(new CreateBucketCommand({ Bucket: input.bucket }), {
      abortSignal: ctx.signal,
    });
    return { bucket: input.bucket, created: true };
  });
