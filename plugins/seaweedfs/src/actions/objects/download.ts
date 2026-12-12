import { z } from "zod";
import { seaweedfs } from "../../component.ts";
import { bucketNameSchema } from "../schemas.ts";

const downloadEventDataSchema = z.object({
  bucket: z.string(),
  key: z.string(),
  contentType: z.string().optional(),
  contentLength: z.number().optional(),
  etag: z.string().optional(),
  bytesSent: z.number().optional(),
});

export const downloadObject = seaweedfs.stream
  .role("viewer")
  .displayName("Download Object")
  .description("Stream an object from S3 as binary chunks")
  .input(
    z.object({
      bucket: bucketNameSchema,
      key: z.string().min(1),
    }),
  )
  .output(downloadEventDataSchema)
  .handler(async function* ({ ctx, input }) {
    const result = await ctx.s3.getObjectStream({
      bucket: input.bucket,
      key: input.key,
    });

    yield {
      event: "meta",
      data: {
        bucket: input.bucket,
        key: input.key,
        contentType: result.contentType,
        ...(result.contentLength !== undefined
          ? { contentLength: result.contentLength }
          : {}),
        etag: result.etag,
      },
    };

    let bytesSent = 0;
    for await (const chunk of result.stream) {
      bytesSent += chunk.byteLength;
      yield {
        event: "chunk",
        binaryChunk: chunk,
      };
    }

    yield {
      event: "done",
      data: {
        bucket: input.bucket,
        key: input.key,
        bytesSent,
      },
    };
  });
