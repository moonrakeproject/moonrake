import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { z } from "zod";
import { seaweedfs } from "../../../components/seaweedfs/index.ts";
import { bucketNameSchema } from "../schemas.ts";

export const del = seaweedfs.mutation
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
    await ctx.s3.send(
      new DeleteObjectCommand({
        Bucket: input.bucket,
        Key: input.key,
      }),
      { abortSignal: ctx.signal },
    );
    return { bucket: input.bucket, key: input.key, deleted: true };
  });
