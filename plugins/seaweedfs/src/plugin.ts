import {
  type ActionHandlerContext,
  defineAction,
  defineComponentType,
  defineOutput,
  definePanel,
  definePlugin,
  defineSettings,
} from "@moonrake/plugin";
import { z } from "zod";
import { type S3Client, s3Client } from "./s3_client.ts";

const settings = defineSettings(
  z.object({
    version: z
      .string()
      .min(1)
      .default("3.85")
      .describe(
        "SeaweedFS container image tag (chrislusf/seaweedfs:<version>)",
      ),
    storageSize: z
      .string()
      .regex(/^\d+(Mi|Gi|Ti)$/, "Must be a Kubernetes quantity like 20Gi")
      .default("20Gi")
      .describe("Persistent volume size for SeaweedFS volumes and filer data"),
    region: z
      .string()
      .min(1)
      .default("us-east-1")
      .describe("S3 region name used for AWS SigV4 signing"),
    s3Port: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .default(8333)
      .describe("TCP port exposed by the SeaweedFS S3 gateway"),
    publicDomain: z
      .string()
      .default("")
      .describe("Optional public hostname to expose S3 via Gateway HTTPRoute"),
    volumeSizeLimitMb: z
      .number()
      .int()
      .min(64)
      .max(30000)
      .default(1024)
      .describe("Maximum size per SeaweedFS volume file in MiB"),
  }),
  {
    version: {
      widget: "text",
      group: "Runtime",
      order: 1,
      placeholder: "3.85",
    },
    storageSize: {
      widget: "text",
      group: "Storage",
      order: 2,
      placeholder: "20Gi",
    },
    region: {
      widget: "text",
      group: "S3 API",
      order: 3,
      placeholder: "us-east-1",
    },
    s3Port: { widget: "number", group: "S3 API", order: 4 },
    publicDomain: {
      widget: "text",
      group: "Networking",
      order: 5,
      placeholder: "s3.example.com",
    },
    volumeSizeLimitMb: {
      widget: "number",
      group: "Storage",
      order: 6,
      unit: "MiB",
    },
  },
);

const bucketNameSchema = z
  .string()
  .min(3)
  .max(63)
  .regex(
    /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/,
    "Bucket name must be lowercase letters, numbers, dots, or hyphens",
  );

function createClientFromContext(ctx: ActionHandlerContext): S3Client {
  const endpoint = ctx.outputs["S3_ENDPOINT"] ?? "";
  if (endpoint.length === 0) {
    throw new Error("SeaweedFS component is missing S3_ENDPOINT output");
  }
  const region = ctx.outputs["S3_REGION"] ?? "us-east-1";
  const accessKeyId = ctx.outputs["S3_ACCESS_KEY_ID"] ?? "";
  const secretAccessKey = ctx.outputs["S3_SECRET_ACCESS_KEY"] ?? "";
  if (accessKeyId.length === 0 || secretAccessKey.length === 0) {
    throw new Error(
      "SeaweedFS component is missing S3_ACCESS_KEY_ID or S3_SECRET_ACCESS_KEY output",
    );
  }
  return s3Client.create({
    endpoint,
    region,
    accessKeyId,
    secretAccessKey,
    signal: ctx.signal,
  });
}

const seaweedfsComponentType = defineComponentType({
  id: "seaweedfs",
  displayName: "SeaweedFS",
  description: "Distributed S3-compatible object storage powered by SeaweedFS",
  schemaVersion: 1,
  settings,
  chart: "charts/seaweedfs",
  outputs: [
    defineOutput({
      name: "S3_ENDPOINT",
      description: "Internal cluster S3 HTTP endpoint",
      sensitive: false,
      source: "secret:{{.instance}}-s3-credentials:S3_ENDPOINT",
    }),
    defineOutput({
      name: "S3_REGION",
      description: "S3 region name configured for this instance",
      sensitive: false,
      source: "secret:{{.instance}}-s3-credentials:S3_REGION",
    }),
    defineOutput({
      name: "S3_PUBLIC_URL",
      description:
        "Public HTTPS URL when publicDomain is set, else S3_ENDPOINT",
      sensitive: false,
      source: "secret:{{.instance}}-s3-credentials:S3_PUBLIC_URL",
    }),
    defineOutput({
      name: "S3_ACCESS_KEY_ID",
      description: "Generated S3 access key ID",
      sensitive: true,
      source: "secret:{{.instance}}-s3-credentials:S3_ACCESS_KEY_ID",
    }),
    defineOutput({
      name: "S3_SECRET_ACCESS_KEY",
      description: "Generated S3 secret access key",
      sensitive: true,
      source: "secret:{{.instance}}-s3-credentials:S3_SECRET_ACCESS_KEY",
    }),
  ],
});

const listBucketsAction = defineAction({
  id: "list-buckets",
  displayName: "List Buckets",
  description: "List all S3 buckets in the SeaweedFS instance",
  componentTypes: ["seaweedfs"],
  role: "viewer",
  mutating: false,
  input: z.object({}),
  output: z.object({
    buckets: z.array(
      z.object({
        name: z.string(),
        creationDate: z.string(),
      }),
    ),
  }),
  handler: async (ctx) => {
    const client = createClientFromContext(ctx);
    const res = await client.listBuckets();
    return {
      buckets: [...res.buckets],
    };
  },
});

const createBucketAction = defineAction({
  id: "create-bucket",
  displayName: "Create Bucket",
  description: "Create a new S3 bucket",
  componentTypes: ["seaweedfs"],
  role: "editor",
  mutating: true,
  input: z.object({
    bucket: bucketNameSchema,
  }),
  output: z.object({
    bucket: z.string(),
    created: z.boolean(),
  }),
  handler: async (ctx, input) => {
    const client = createClientFromContext(ctx);
    return client.createBucket({ bucket: input.bucket });
  },
});

const deleteBucketAction = defineAction({
  id: "delete-bucket",
  displayName: "Delete Bucket",
  description: "Delete an empty S3 bucket",
  componentTypes: ["seaweedfs"],
  role: "editor",
  mutating: true,
  input: z.object({
    bucket: bucketNameSchema,
  }),
  output: z.object({
    bucket: z.string(),
    deleted: z.boolean(),
  }),
  handler: async (ctx, input) => {
    const client = createClientFromContext(ctx);
    return client.deleteBucket({ bucket: input.bucket });
  },
});

const listObjectsAction = defineAction({
  id: "list-objects",
  displayName: "List Objects",
  description: "List objects and folder prefixes inside an S3 bucket",
  componentTypes: ["seaweedfs"],
  role: "viewer",
  mutating: false,
  input: z.object({
    bucket: bucketNameSchema,
    prefix: z.string().default(""),
    delimiter: z.string().default("/"),
    maxKeys: z.number().int().min(1).max(1000).optional(),
    continuationToken: z.string().optional(),
  }),
  output: z.object({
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
  handler: async (ctx, input) => {
    const client = createClientFromContext(ctx);
    const res = await client.listObjects({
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
  },
});

const uploadObjectAction = defineAction({
  id: "upload-object",
  displayName: "Upload Object",
  description: "Upload a file into an S3 bucket (base64 or UTF-8 content)",
  componentTypes: ["seaweedfs"],
  role: "editor",
  mutating: true,
  input: z.object({
    bucket: bucketNameSchema,
    key: z.string().min(1),
    content: z.string(),
    encoding: z.enum(["base64", "utf8"]).default("base64"),
    contentType: z.string().min(1).default("application/octet-stream"),
  }),
  output: z.object({
    bucket: z.string(),
    key: z.string(),
    etag: z.string(),
    size: z.number(),
  }),
  handler: async (ctx, input) => {
    const client = createClientFromContext(ctx);
    const body =
      input.encoding === "base64"
        ? Buffer.from(input.content, "base64")
        : Buffer.from(input.content, "utf8");
    return client.putObject({
      bucket: input.bucket,
      key: input.key,
      body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
      contentType: input.contentType,
    });
  },
});

const downloadObjectAction = defineAction({
  id: "download-object",
  displayName: "Download Object",
  description: "Stream an object from S3 as binary chunks",
  componentTypes: ["seaweedfs"],
  role: "viewer",
  mutating: false,
  streaming: true,
  input: z.object({
    bucket: bucketNameSchema,
    key: z.string().min(1),
  }),
  async *handler(ctx, input) {
    const client = createClientFromContext(ctx);
    const result = await client.getObjectStream({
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
  },
});

const deleteObjectAction = defineAction({
  id: "delete-object",
  displayName: "Delete Object",
  description: "Delete an object from an S3 bucket",
  componentTypes: ["seaweedfs"],
  role: "editor",
  mutating: true,
  input: z.object({
    bucket: bucketNameSchema,
    key: z.string().min(1),
  }),
  output: z.object({
    bucket: z.string(),
    key: z.string(),
    deleted: z.boolean(),
  }),
  handler: async (ctx, input) => {
    const client = createClientFromContext(ctx);
    return client.deleteObject({
      bucket: input.bucket,
      key: input.key,
    });
  },
});

const bucketsPanel = definePanel({
  id: "buckets",
  title: "Bucket Browser",
  componentTypes: ["seaweedfs"],
  entrypoint: "src/panels/buckets.tsx",
  requiredAction: "list-buckets",
});

export const plugin = definePlugin({
  name: "seaweedfs",
  displayName: "SeaweedFS",
  description:
    "Managed SeaweedFS S3-compatible object storage with streaming Bucket Browser",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-seaweedfs",
  componentTypes: [seaweedfsComponentType],
  actions: [
    listBucketsAction,
    createBucketAction,
    deleteBucketAction,
    listObjectsAction,
    uploadObjectAction,
    downloadObjectAction,
    deleteObjectAction,
  ],
  panels: [bucketsPanel],
  backend: {
    chart: "charts/backend",
    port: 8080,
  },
});

export default plugin;
