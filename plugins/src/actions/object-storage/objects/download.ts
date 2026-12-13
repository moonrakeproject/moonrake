import { GetObjectCommand } from "@aws-sdk/client-s3";
import { z } from "zod";
import { objectStorage } from "../../../components/object-storage/index.ts";
import { bucketNameSchema, stripQuotes } from "../schemas.ts";

const downloadEventDataSchema = z.object({
  bucket: z.string(),
  key: z.string(),
  contentType: z.string().optional(),
  contentLength: z.number().optional(),
  etag: z.string().optional(),
  bytesSent: z.number().optional(),
});

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof value[Symbol.asyncIterator] === "function"
  );
}

function toUint8Array(chunk: unknown): Uint8Array | undefined {
  if (chunk instanceof Uint8Array) {
    return chunk.byteLength > 0 ? chunk : undefined;
  }
  if (typeof chunk === "string" && chunk.length > 0) {
    return Buffer.from(chunk, "utf8");
  }
  return undefined;
}

async function* streamBodyChunks(body: unknown): AsyncIterable<Uint8Array> {
  if (body === undefined || body === null) return;
  if (isAsyncIterable(body)) {
    for await (const rawChunk of body) {
      const bytes = toUint8Array(rawChunk);
      if (bytes !== undefined) {
        yield bytes;
      }
    }
    return;
  }
  if (
    typeof body === "object" &&
    "transformToByteArray" in body &&
    typeof body.transformToByteArray === "function"
  ) {
    const bytes: unknown = await body.transformToByteArray();
    const normalized = toUint8Array(bytes);
    if (normalized !== undefined) {
      yield normalized;
    }
  }
}

export const download = objectStorage.stream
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
    const res = await ctx.s3.send(
      new GetObjectCommand({
        Bucket: input.bucket,
        Key: input.key,
      }),
      { abortSignal: ctx.signal },
    );

    yield {
      event: "meta",
      data: {
        bucket: input.bucket,
        key: input.key,
        contentType: res.ContentType ?? "application/octet-stream",
        ...(res.ContentLength !== undefined
          ? { contentLength: res.ContentLength }
          : {}),
        etag: stripQuotes(res.ETag),
      },
    };

    let bytesSent = 0;
    for await (const chunk of streamBodyChunks(res.Body)) {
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
