import { defineComponent, PluginError } from "@moonrake/plugin";
import { Meilisearch } from "meilisearch";
import { z } from "zod";

export const meilisearchSettings = z.object({
  version: z
    .string()
    .min(1)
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
    .regex(/^\d+(Mi|Gi|Ti)$/, "Must be a Kubernetes quantity like 10Gi")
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

export const meilisearch = defineComponent({
  displayName: "Meilisearch",
  icon: "search",
  description: "Fast, typo-tolerant full-text search engine",
  chart: "charts/meilisearch",
  settings: meilisearchSettings,
  outputs: {
    MEILI_HOST: {
      description: "Cluster DNS hostname for the Meilisearch instance",
      source: "service:{{.instance}}:host",
    },
    MEILI_URL: {
      description: "Internal HTTP URL for the Meilisearch REST API",
      source: "template:http://{{.outputs.MEILI_HOST}}:7700",
    },
    MEILI_MASTER_KEY: {
      description: "Master API key used to authenticate Meilisearch requests",
      sensitive: true,
      source: "secret:{{.instance}}-master-key:MEILI_MASTER_KEY",
    },
  },
  use: async ({ ctx, next }) => {
    const meili = new Meilisearch({
      host: ctx.requireOutput("MEILI_URL"),
      apiKey: ctx.requireOutput("MEILI_MASTER_KEY"),
    });
    try {
      return await next({ meili });
    } catch (err) {
      throw PluginError.fromError(err);
    }
  },
});
