import { z } from "zod";

export const settings = z.object({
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
