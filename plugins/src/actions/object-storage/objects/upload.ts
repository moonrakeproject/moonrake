import { PutObjectCommand } from "@aws-sdk/client-s3";
import { z } from "zod";
import { objectStorage } from "../../../components/object-storage/index.ts";
import { bucketNameSchema, stripQuotes } from "../schemas.ts";

export const upload = objectStorage.mutation
  .role("editor")
  .displayName("Upload Object")
  .description("Upload a file into an S3 bucket (base64 or UTF-8 content)")
  .input(
    z.object({
      bucket: bucketNameSchema,
      key: z.string().min(1),
      content: z.string(),
      encoding: z.enum(["base64", "utf8"]).default("base64"),
      contentType: z.string().min(1).default("application/octet-stream"),
    }),
  )
  .output(
    z.object({
      bucket: z.string(),
      key: z.string(),
      etag: z.string(),
      size: z.number(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    const buf =
      input.encoding === "base64"
        ? Buffer.from(input.content, "base64")
        : Buffer.from(input.content, "utf8");
    const body = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const res = await ctx.s3.send(
      new PutObjectCommand({
        Bucket: input.bucket,
        Key: input.key,
        Body: body,
        ContentType: input.contentType,
      }),
      { abortSignal: ctx.signal },
    );
    return {
      bucket: input.bucket,
      key: input.key,
      etag: stripQuotes(res.ETag),
      size: body.byteLength,
    };
  });
