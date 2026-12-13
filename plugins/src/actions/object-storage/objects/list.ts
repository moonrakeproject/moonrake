import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { z } from "zod";
import { objectStorage } from "../../../components/object-storage/index.ts";
import { bucketNameSchema, stripQuotes } from "../schemas.ts";

export const list = objectStorage.query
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
    const res = await ctx.s3.send(
      new ListObjectsV2Command({
        Bucket: input.bucket,
        ...(input.prefix.length > 0 ? { Prefix: input.prefix } : {}),
        ...(input.delimiter.length > 0 ? { Delimiter: input.delimiter } : {}),
        ...(input.maxKeys !== undefined ? { MaxKeys: input.maxKeys } : {}),
        ...(input.continuationToken !== undefined
          ? { ContinuationToken: input.continuationToken }
          : {}),
      }),
      { abortSignal: ctx.signal },
    );

    const objects: {
      key: string;
      size: number;
      lastModified: string;
      etag: string;
    }[] = [];
    for (const item of res.Contents ?? []) {
      if (!item.Key) continue;
      objects.push({
        key: item.Key,
        size: item.Size ?? 0,
        lastModified: item.LastModified?.toISOString() ?? "",
        etag: stripQuotes(item.ETag),
      });
    }

    const prefixes: string[] = [];
    for (const entry of res.CommonPrefixes ?? []) {
      if (entry.Prefix) {
        prefixes.push(entry.Prefix);
      }
    }

    return {
      bucket: input.bucket,
      prefix: input.prefix,
      delimiter: input.delimiter,
      objects,
      prefixes,
      isTruncated: res.IsTruncated ?? false,
      ...(res.NextContinuationToken !== undefined
        ? { nextContinuationToken: res.NextContinuationToken }
        : {}),
    };
  });
