import { z } from "zod";
import { settingPatterns } from "../validation.ts";

export const settings = z.object({
  version: z
    .string()
    .min(1)
    .max(128)
    .regex(
      settingPatterns.imageTag,
      "Must be a valid container image tag (e.g. 1.13)",
    )
    .default("1.13")
    .meta({
      title: "Version",
      description:
        "Meilisearch container image version (getmeili/meilisearch:v<version>)",
      examples: ["1.13"],
      group: "Runtime",
    }),
  env: z.enum(["production", "development"]).default("production").meta({
    title: "Environment",
    description: "Meilisearch runtime environment mode (MEILI_ENV)",
    group: "Runtime",
  }),
  storageSize: z
    .string()
    .regex(settingPatterns.k8sMemory, "Must be a storage size like 10Gi")
    .default("10Gi")
    .meta({
      title: "Storage Size",
      description: "Persistent volume size for Meilisearch data",
      examples: ["10Gi"],
      group: "Storage",
    }),
  maxIndexingMemoryMb: z.number().int().min(128).max(65536).default(1024).meta({
    title: "Max Indexing Memory",
    description: "Maximum memory in MiB allocated for indexing",
    group: "Performance",
    unit: "MiB",
  }),
  noAnalytics: z.boolean().default(true).meta({
    title: "Disable Analytics",
    description: "Disable Meilisearch anonymous telemetry",
    group: "Privacy",
  }),
});

export const meilisearchHelmSettings = settings.extend({
  version: z.enum(["1.56.0", "1.13.3"]).default("1.56.0").meta({
    title: "Version",
    description: "Pinned Meilisearch image version for the official Helm chart",
    group: "Runtime",
  }),
});
