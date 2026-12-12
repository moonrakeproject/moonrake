import { defineComponent, PluginError } from "@moonrake/plugin";
import { z } from "zod";
import { s3Client } from "./s3_client.ts";

export const seaweedfsSettings = z.object({
  version: z
    .string()
    .min(1)
    .default("3.85")
    .meta({
      title: "Version",
      description:
        "SeaweedFS container image tag (chrislusf/seaweedfs:<version>)",
      examples: ["3.85"],
      group: "Runtime",
    }),
  storageSize: z
    .string()
    .regex(/^\d+(Mi|Gi|Ti)$/, "Must be a Kubernetes quantity like 20Gi")
    .default("20Gi")
    .meta({
      title: "Storage Size",
      description:
        "Persistent volume size for SeaweedFS volumes and filer data",
      examples: ["20Gi"],
      group: "Storage",
    }),
  region: z
    .string()
    .min(1)
    .default("us-east-1")
    .meta({
      title: "Region",
      description: "S3 region name used for AWS SigV4 signing",
      examples: ["us-east-1"],
      group: "S3 API",
    }),
  s3Port: z.number().int().min(1).max(65535).default(8333).meta({
    title: "S3 Port",
    description: "TCP port exposed by the SeaweedFS S3 gateway",
    group: "S3 API",
  }),
  publicDomain: z
    .string()
    .default("")
    .meta({
      title: "Public Domain",
      description:
        "Optional public hostname to expose S3 via Gateway HTTPRoute",
      examples: ["s3.example.com"],
      group: "Networking",
    }),
  volumeSizeLimitMb: z.number().int().min(64).max(30000).default(1024).meta({
    title: "Volume Size Limit",
    description: "Maximum size per SeaweedFS volume file in MiB",
    group: "Storage",
    unit: "MiB",
  }),
});

export const seaweedfs = defineComponent({
  displayName: "SeaweedFS",
  description: "Distributed S3-compatible object storage powered by SeaweedFS",
  chart: "charts/seaweedfs",
  settings: seaweedfsSettings,
  outputs: {
    S3_ENDPOINT: {
      description: "Internal cluster S3 HTTP endpoint",
      source: "secret:{{.instance}}-s3-credentials:S3_ENDPOINT",
    },
    S3_REGION: {
      description: "S3 region name configured for this instance",
      source: "secret:{{.instance}}-s3-credentials:S3_REGION",
    },
    S3_PUBLIC_URL: {
      description:
        "Public HTTPS URL when publicDomain is set, else S3_ENDPOINT",
      source: "secret:{{.instance}}-s3-credentials:S3_PUBLIC_URL",
    },
    S3_ACCESS_KEY_ID: {
      description: "Generated S3 access key ID",
      sensitive: true,
      source: "secret:{{.instance}}-s3-credentials:S3_ACCESS_KEY_ID",
    },
    S3_SECRET_ACCESS_KEY: {
      description: "Generated S3 secret access key",
      sensitive: true,
      source: "secret:{{.instance}}-s3-credentials:S3_SECRET_ACCESS_KEY",
    },
  },
  use: async ({ ctx, next }) => {
    const endpoint = ctx.requireOutput("S3_ENDPOINT");
    const accessKeyId = ctx.requireOutput("S3_ACCESS_KEY_ID");
    const secretAccessKey = ctx.requireOutput("S3_SECRET_ACCESS_KEY");
    const region = ctx.outputs.S3_REGION || "us-east-1";

    const s3 = s3Client.create({
      endpoint,
      region,
      accessKeyId,
      secretAccessKey,
      signal: ctx.signal,
    });

    try {
      return await next({ s3 });
    } catch (err) {
      throw PluginError.fromError(err);
    } finally {
      s3.destroy();
    }
  },
});
