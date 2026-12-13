import { z } from "zod";
import { settingPatterns } from "../validation.ts";

export const settings = z.object({
  version: z
    .string()
    .min(1)
    .max(128)
    .regex(
      settingPatterns.imageTag,
      "Must be a valid container image tag (e.g. 3.85)",
    )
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
    .regex(settingPatterns.k8sMemory, "Must be a storage size like 20Gi")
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
    .max(63)
    .regex(settingPatterns.s3Region, "Must be an S3 region like us-east-1")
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
    .max(253)
    .regex(
      settingPatterns.optionalHostname,
      "Must be a valid DNS hostname like s3.example.com",
    )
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

export const minioSettings = z.object({
  version: z
    .enum(["RELEASE.2025-04-22T22-12-26Z", "RELEASE.2025-02-28T09-55-16Z"])
    .default("RELEASE.2025-04-22T22-12-26Z")
    .meta({
      title: "MinIO Release",
      description: "Pinned MinIO container release tag",
      group: "Runtime",
    }),
  storageSize: z
    .string()
    .regex(settingPatterns.k8sMemory, "Must be a storage size like 20Gi")
    .default("20Gi")
    .meta({
      title: "Storage Size",
      description: "Persistent volume size for MinIO object data",
      examples: ["20Gi"],
      group: "Storage",
    }),
  region: z
    .string()
    .min(1)
    .max(63)
    .regex(settingPatterns.s3Region, "Must be an S3 region like us-east-1")
    .default("us-east-1")
    .meta({
      title: "Region",
      description: "S3 region name used for AWS SigV4 signing",
      examples: ["us-east-1"],
      group: "S3 API",
    }),
  publicDomain: z
    .string()
    .max(253)
    .regex(
      settingPatterns.optionalHostname,
      "Must be a valid DNS hostname like s3.example.com",
    )
    .default("")
    .meta({
      title: "Public Domain",
      description:
        "Optional public hostname to expose S3 via Gateway HTTPRoute",
      examples: ["s3.example.com"],
      group: "Networking",
    }),
});

export const minioOperatorSettings = minioSettings.extend({
  servers: z.number().int().min(1).max(16).default(4).meta({
    title: "Servers",
    description: "Number of MinIO server pods in the Tenant pool",
    group: "High Availability",
  }),
  volumesPerServer: z.number().int().min(1).max(8).default(2).meta({
    title: "Volumes per Server",
    description: "Number of erasure-coded persistent volumes per MinIO server",
    group: "High Availability",
  }),
});

export const seaweedfsOperatorSettings = settings.extend({
  masterReplicas: z.number().int().min(1).max(5).default(3).meta({
    title: "Master Replicas",
    description: "Number of SeaweedFS master nodes",
    group: "High Availability",
  }),
  volumeReplicas: z.number().int().min(1).max(16).default(3).meta({
    title: "Volume Replicas",
    description: "Number of SeaweedFS volume server pods",
    group: "High Availability",
  }),
  filerReplicas: z.number().int().min(1).max(5).default(2).meta({
    title: "Filer Replicas",
    description: "Number of SeaweedFS filer pods",
    group: "High Availability",
  }),
  s3Replicas: z.number().int().min(1).max(5).default(2).meta({
    title: "S3 Gateway Replicas",
    description: "Number of stateless SeaweedFS S3 gateway pods",
    group: "High Availability",
  }),
});
