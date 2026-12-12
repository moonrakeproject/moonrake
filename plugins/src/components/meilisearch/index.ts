import { defineComponent, PluginError } from "@moonrake/plugin";
import { Meilisearch } from "meilisearch";
import { settings } from "./settings.ts";

export const meilisearch = defineComponent({
  displayName: "Meilisearch",
  icon: "search",
  description: "Fast, typo-tolerant full-text search engine",
  workload: {
    kind: "stateful",
    image: "getmeili/meilisearch:v{{ .settings.version }}",
    ports: [{ name: "http", port: 7700 }],
    secrets: {
      masterKey: { generate: "alphanumeric", length: 32 },
    },
    env: {
      MEILI_HTTP_ADDR: "0.0.0.0:7700",
      MEILI_DB_PATH: "/meili_data/data.ms",
      MEILI_ENV: "{{ .settings.env }}",
      MEILI_MASTER_KEY: "{{ .secrets.masterKey }}",
      MEILI_MAX_INDEXING_MEMORY: "{{ .settings.maxIndexingMemoryMb }}Mb",
      MEILI_NO_ANALYTICS: "{{ .settings.noAnalytics }}",
    },
    volumes: [
      {
        name: "data",
        mountPath: "/meili_data",
        size: "{{ .settings.storageSize }}",
      },
    ],
    probes: {
      readiness: {
        httpGet: { path: "/health", port: "http" },
        initialDelaySeconds: 5,
        periodSeconds: 10,
      },
      liveness: {
        httpGet: { path: "/health", port: "http" },
        initialDelaySeconds: 15,
        periodSeconds: 20,
      },
    },
  },
  settings,
  outputs: {
    MEILI_HOST: {
      value: "{{ .service.host }}",
      description: "Cluster DNS hostname for the Meilisearch instance",
    },
    MEILI_URL: {
      value: "http://{{ .service.host }}:{{ .service.port.http }}",
      description: "Internal HTTP URL for the Meilisearch REST API",
    },
    MEILI_MASTER_KEY: {
      value: "{{ .secrets.masterKey }}",
      description: "Master API key used to authenticate Meilisearch requests",
      sensitive: true,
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
