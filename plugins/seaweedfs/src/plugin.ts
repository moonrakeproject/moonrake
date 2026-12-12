import { definePlugin } from "@moonrake/plugin";
import { z } from "zod";
import { seaweedfs } from "./component.ts";

const bucketNameSchema = z
  .string()
  .min(3)
  .max(63)
  .regex(
    /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/,
    "Bucket name must be lowercase letters, numbers, dots, or hyphens",
  );

const downloadEventDataSchema = z.object({
  bucket: z.string(),
  key: z.string(),
  contentType: z.string().optional(),
  contentLength: z.number().optional(),
  etag: z.string().optional(),
  bytesSent: z.number().optional(),
});

export const plugin = definePlugin({
  name: "seaweedfs",
  displayName: "SeaweedFS",
  description:
    "Managed SeaweedFS S3-compatible object storage with streaming Bucket Browser",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-seaweedfs",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-seaweedfs:0.1.0",
    port: 8080,
  },
  components: {
    seaweedfs,
  },
  actions: {
    listBuckets: seaweedfs.query
      .role("viewer")
      .displayName("List Buckets")
      .description("List all S3 buckets in the SeaweedFS instance")
      .output(
        z.object({
          buckets: z.array(
            z.object({
              name: z.string(),
              creationDate: z.string(),
            }),
          ),
        }),
      )
      .handler(async ({ ctx }) => {
        const res = await ctx.s3.listBuckets();
        return {
          buckets: [...res.buckets],
        };
      }),

    createBucket: seaweedfs.mutation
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
      }),

    deleteBucket: seaweedfs.mutation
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
        return ctx.s3.deleteBucket({ bucket: input.bucket });
      }),

    listObjects: seaweedfs.query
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
      }),

    uploadObject: seaweedfs.mutation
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
      }),

    downloadObject: seaweedfs.stream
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
      }),

    deleteObject: seaweedfs.mutation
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
        return ctx.s3.deleteObject({
          bucket: input.bucket,
          key: input.key,
        });
      }),
  },
});

export default plugin;
