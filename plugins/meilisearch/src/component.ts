import {
  defineComponent,
  PluginError,
  type PluginErrorCode,
} from "@moonrake/plugin";
import { z } from "zod";
import { MeiliClientError, meiliClient } from "./meili_client.ts";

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
      widget: "text",
      group: "Runtime",
      placeholder: "1.13",
    }),
  env: z.enum(["production", "development"]).default("production").meta({
    title: "Environment",
    description: "Meilisearch runtime environment mode (MEILI_ENV)",
    widget: "select",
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
      widget: "text",
      group: "Storage",
      placeholder: "10Gi",
    }),
  maxIndexingMemoryMb: z.number().int().min(128).max(65536).default(1024).meta({
    title: "Max Indexing Memory",
    description: "Maximum memory in MiB allocated for indexing",
    widget: "number",
    group: "Performance",
    unit: "MiB",
  }),
  noAnalytics: z.boolean().default(true).meta({
    title: "Disable Analytics",
    description: "Disable Meilisearch anonymous telemetry",
    widget: "switch",
    group: "Privacy",
  }),
});

function mapMeiliStatusToErrorCode(status: number): PluginErrorCode {
  switch (status) {
    case 400:
      return "BAD_REQUEST";
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    case 503:
      return "UNAVAILABLE";
    default:
      return "INTERNAL";
  }
}

export const meilisearch = defineComponent({
  displayName: "Meilisearch",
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
    const url =
      ctx.outputs.MEILI_URL ||
      (ctx.outputs.MEILI_HOST ? `http://${ctx.outputs.MEILI_HOST}:7700` : "");
    if (url.length === 0) {
      throw new PluginError(
        "PRECONDITION_FAILED",
        "Meilisearch component is missing MEILI_URL or MEILI_HOST output",
      );
    }

    const meili = meiliClient.create({
      url,
      masterKey: ctx.outputs.MEILI_MASTER_KEY ?? "",
      signal: ctx.signal,
    });

    try {
      return await next({ meili });
    } catch (err) {
      if (err instanceof MeiliClientError) {
        throw new PluginError(
          mapMeiliStatusToErrorCode(err.status),
          err.message,
          { cause: err },
        );
      }
      throw err;
    }
  },
});
