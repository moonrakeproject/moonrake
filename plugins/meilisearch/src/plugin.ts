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
import { type MeiliClient, meiliClient } from "./meili_client.ts";

const settings = defineSettings(
  z.object({
    version: z
      .string()
      .min(1)
      .default("1.13")
      .describe(
        "Meilisearch container image version (getmeili/meilisearch:v<version>)",
      ),
    env: z
      .enum(["production", "development"])
      .default("production")
      .describe("Meilisearch runtime environment mode (MEILI_ENV)"),
    storageSize: z
      .string()
      .regex(/^\d+(Mi|Gi|Ti)$/, "Must be a Kubernetes quantity like 10Gi")
      .default("10Gi")
      .describe("Persistent volume size for Meilisearch data"),
    maxIndexingMemoryMb: z
      .number()
      .int()
      .min(128)
      .max(65536)
      .default(1024)
      .describe("Maximum memory in MiB allocated for indexing"),
    noAnalytics: z
      .boolean()
      .default(true)
      .describe("Disable Meilisearch anonymous telemetry"),
  }),
  {
    version: {
      widget: "text",
      group: "Runtime",
      order: 1,
      placeholder: "1.13",
    },
    env: { widget: "select", group: "Runtime", order: 2 },
    storageSize: {
      widget: "text",
      group: "Storage",
      order: 3,
      placeholder: "10Gi",
    },
    maxIndexingMemoryMb: {
      widget: "number",
      group: "Performance",
      order: 4,
      unit: "MiB",
    },
    noAnalytics: { widget: "switch", group: "Privacy", order: 5 },
  },
);

function createClientFromContext(ctx: ActionHandlerContext): MeiliClient {
  const url =
    ctx.outputs["MEILI_URL"] ??
    (ctx.outputs["MEILI_HOST"]
      ? `http://${ctx.outputs["MEILI_HOST"]}:7700`
      : "");
  if (url.length === 0) {
    throw new Error(
      "Meilisearch component is missing MEILI_URL or MEILI_HOST output",
    );
  }
  const masterKey = ctx.outputs["MEILI_MASTER_KEY"] ?? "";
  return meiliClient.create({
    url,
    masterKey,
    signal: ctx.signal,
  });
}

const taskInfoSchema = z.object({
  taskUid: z.number(),
  indexUid: z.string().nullable(),
  status: z.string(),
  type: z.string(),
  enqueuedAt: z.string(),
});

const meilisearchComponentType = defineComponentType({
  id: "meilisearch",
  displayName: "Meilisearch",
  description: "Fast, typo-tolerant full-text search engine",
  schemaVersion: 1,
  settings,
  chart: "charts/meilisearch",
  outputs: [
    defineOutput({
      name: "MEILI_HOST",
      description: "Cluster DNS hostname for the Meilisearch instance",
      sensitive: false,
      source: "service:{{.instance}}:host",
    }),
    defineOutput({
      name: "MEILI_URL",
      description: "Internal HTTP URL for the Meilisearch REST API",
      sensitive: false,
      source: "template:http://{{.outputs.MEILI_HOST}}:7700",
    }),
    defineOutput({
      name: "MEILI_MASTER_KEY",
      description: "Master API key used to authenticate Meilisearch requests",
      sensitive: true,
      source: "secret:{{.instance}}-master-key:MEILI_MASTER_KEY",
    }),
  ],
});

const listIndexesAction = defineAction({
  id: "list-indexes",
  displayName: "List Indexes",
  description: "List search indexes in the Meilisearch instance",
  componentTypes: ["meilisearch"],
  role: "viewer",
  mutating: false,
  input: z.object({
    limit: z.number().int().min(1).max(1000).optional(),
    offset: z.number().int().min(0).optional(),
  }),
  output: z.object({
    results: z.array(
      z.object({
        uid: z.string(),
        primaryKey: z.string().nullable(),
        createdAt: z.string(),
        updatedAt: z.string(),
      }),
    ),
    offset: z.number(),
    limit: z.number(),
    total: z.number(),
  }),
  handler: async (ctx, input) => {
    const client = createClientFromContext(ctx);
    const res = await client.listIndexes({
      limit: input.limit,
      offset: input.offset,
    });
    return {
      results: [...res.results],
      offset: res.offset,
      limit: res.limit,
      total: res.total,
    };
  },
});

const searchAction = defineAction({
  id: "search",
  displayName: "Search Index",
  description: "Run a full-text search query against a Meilisearch index",
  componentTypes: ["meilisearch"],
  role: "viewer",
  mutating: false,
  input: z.object({
    indexUid: z.string().min(1),
    query: z.string().default(""),
    filter: z.string().optional(),
    facets: z.array(z.string()).optional(),
    sort: z.array(z.string()).optional(),
    limit: z.number().int().min(1).max(1000).default(20),
    offset: z.number().int().min(0).default(0),
  }),
  output: z.object({
    hits: z.array(z.record(z.string(), z.unknown())),
    query: z.string(),
    processingTimeMs: z.number(),
    limit: z.number(),
    offset: z.number(),
    estimatedTotalHits: z.number(),
    facetDistribution: z
      .record(z.string(), z.record(z.string(), z.number()))
      .optional(),
  }),
  handler: async (ctx, input) => {
    const client = createClientFromContext(ctx);
    const res = await client.search({
      indexUid: input.indexUid,
      query: input.query,
      filter: input.filter,
      facets: input.facets,
      sort: input.sort,
      limit: input.limit,
      offset: input.offset,
    });
    return {
      hits: [...res.hits],
      query: res.query,
      processingTimeMs: res.processingTimeMs,
      limit: res.limit,
      offset: res.offset,
      estimatedTotalHits: res.estimatedTotalHits,
      ...(res.facetDistribution !== undefined
        ? { facetDistribution: res.facetDistribution }
        : {}),
    };
  },
});

const getSettingsAction = defineAction({
  id: "get-settings",
  displayName: "Get Index Settings",
  description: "Inspect configuration settings for a Meilisearch index",
  componentTypes: ["meilisearch"],
  role: "viewer",
  mutating: false,
  input: z.object({
    indexUid: z.string().min(1),
  }),
  output: z.object({
    indexUid: z.string(),
    settings: z.record(z.string(), z.unknown()),
  }),
  handler: async (ctx, input) => {
    const client = createClientFromContext(ctx);
    const indexSettings = await client.getSettings({
      indexUid: input.indexUid,
    });
    return {
      indexUid: input.indexUid,
      settings: indexSettings,
    };
  },
});

const addDocumentsAction = defineAction({
  id: "add-documents",
  displayName: "Add Documents",
  description: "Add or update JSON documents in a Meilisearch index",
  componentTypes: ["meilisearch"],
  role: "editor",
  mutating: true,
  input: z.object({
    indexUid: z.string().min(1),
    documents: z.array(z.record(z.string(), z.unknown())).min(1),
    primaryKey: z.string().min(1).optional(),
  }),
  output: taskInfoSchema,
  handler: async (ctx, input) => {
    const client = createClientFromContext(ctx);
    return client.addDocuments({
      indexUid: input.indexUid,
      documents: input.documents,
      primaryKey: input.primaryKey,
    });
  },
});

const deleteDocumentAction = defineAction({
  id: "delete-document",
  displayName: "Delete Document",
  description: "Delete a single document by ID from a Meilisearch index",
  componentTypes: ["meilisearch"],
  role: "editor",
  mutating: true,
  input: z.object({
    indexUid: z.string().min(1),
    documentId: z.string().min(1),
  }),
  output: taskInfoSchema,
  handler: async (ctx, input) => {
    const client = createClientFromContext(ctx);
    return client.deleteDocuments({
      indexUid: input.indexUid,
      documentIds: [input.documentId],
    });
  },
});

const createIndexAction = defineAction({
  id: "create-index",
  displayName: "Create Index",
  description: "Create a new Meilisearch index",
  componentTypes: ["meilisearch"],
  role: "editor",
  mutating: true,
  input: z.object({
    uid: z
      .string()
      .min(1)
      .regex(
        /^[a-zA-Z0-9_-]+$/,
        "Index UID may only contain letters, numbers, hyphens, and underscores",
      ),
    primaryKey: z.string().min(1).optional(),
  }),
  output: taskInfoSchema,
  handler: async (ctx, input) => {
    const client = createClientFromContext(ctx);
    return client.createIndex({
      uid: input.uid,
      primaryKey: input.primaryKey,
    });
  },
});

const playgroundPanel = definePanel({
  id: "playground",
  title: "Search Playground",
  componentTypes: ["meilisearch"],
  entrypoint: "src/panels/playground.tsx",
  requiredAction: "list-indexes",
});

export const plugin = definePlugin({
  name: "meilisearch",
  displayName: "Meilisearch",
  description:
    "Managed Meilisearch full-text search component with interactive Search Playground",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-meilisearch",
  componentTypes: [meilisearchComponentType],
  actions: [
    listIndexesAction,
    searchAction,
    getSettingsAction,
    addDocumentsAction,
    deleteDocumentAction,
    createIndexAction,
  ],
  panels: [playgroundPanel],
  backend: {
    chart: "charts/backend",
    port: 8080,
  },
});

export default plugin;
