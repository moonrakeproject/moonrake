import { z } from "zod";
import { seaweedfs } from "../../component.ts";
import { bucketNameSchema } from "../schemas.ts";

export const listObjects = seaweedfs.query
  .role("viewer")
  .displayName("List Objects")
  .description("List objects and folder prefixes inside an S3 bucket")
  .input(
    z.object({
      bucket: bucketNameSchema,
      prefix: z.string().default(""),
      delimiter: z.string().default("/"),
      maxKeys: z.number().int().min(1).max(1000).optional(),
      continuationToken: z.string().optional(),
    }),
  )
  .output(
    z.object({
      bucket: z.string(),
      prefix: z.string(),
      delimiter: z.string(),
      objects: z.array(
        z.object({
          key: z.string(),
          size: z.number(),
          lastModified: z.string(),
          etag: z.string(),
        }),
      ),
      prefixes: z.array(z.string()),
      isTruncated: z.boolean(),
      nextContinuationToken: z.string().optional(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    const res = await ctx.s3.listObjects({
      bucket: input.bucket,
      prefix: input.prefix,
      delimiter: input.delimiter,
      maxKeys: input.maxKeys,
      continuationToken: input.continuationToken,
    });
    return {
      bucket: res.bucket,
      prefix: res.prefix,
      delimiter: res.delimiter,
      objects: [...res.objects],
      prefixes: [...res.prefixes],
      isTruncated: res.isTruncated,
      ...(res.nextContinuationToken !== undefined
        ? { nextContinuationToken: res.nextContinuationToken }
        : {}),
    };
  });
