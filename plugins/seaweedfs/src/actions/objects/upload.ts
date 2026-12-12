import { z } from "zod";
import { seaweedfs } from "../../component.ts";
import { bucketNameSchema } from "../schemas.ts";

export const uploadObject = seaweedfs.mutation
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
    const body =
      input.encoding === "base64"
        ? Buffer.from(input.content, "base64")
        : Buffer.from(input.content, "utf8");
    return ctx.s3.putObject({
      bucket: input.bucket,
      key: input.key,
      body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
      contentType: input.contentType,
    });
  });
