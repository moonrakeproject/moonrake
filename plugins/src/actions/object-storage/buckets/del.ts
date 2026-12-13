import { DeleteBucketCommand } from "@aws-sdk/client-s3";
import { z } from "zod";
import { objectStorage } from "../../../components/object-storage/index.ts";
import { bucketNameSchema } from "../schemas.ts";

export const del = objectStorage.mutation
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
    await ctx.s3.send(new DeleteBucketCommand({ Bucket: input.bucket }), {
      abortSignal: ctx.signal,
    });
    return { bucket: input.bucket, deleted: true };
  });
