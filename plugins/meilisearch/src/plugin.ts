import { definePlugin } from "@moonrake/plugin";
import { z } from "zod";
import { meilisearch } from "./component.ts";

const taskInfoSchema = z.object({
  taskUid: z.number(),
  indexUid: z.string().nullable(),
  status: z.string(),
  type: z.string(),
  enqueuedAt: z.string(),
});

export const plugin = definePlugin({
  name: "meilisearch",
  displayName: "Meilisearch",
  description:
    "Managed Meilisearch full-text search component with interactive Search Playground",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-meilisearch",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-meilisearch:0.1.0",
    port: 8080,
  },
  components: {
    meilisearch,
  },
  actions: {
    listIndexes: meilisearch.query
      .role("viewer")
      .displayName("List Indexes")
      .description("List search indexes in the Meilisearch instance")
      .input(
        z
          .object({
            limit: z.number().int().min(1).max(1000).optional(),
            offset: z.number().int().min(0).optional(),
          })
          .default({}),
      )
      .output(
        z.object({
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
      )
      .handler(async ({ ctx, input }) => {
        const res = await ctx.meili.listIndexes({
          limit: input.limit,
          offset: input.offset,
        });
        return {
          results: [...res.results],
          offset: res.offset,
          limit: res.limit,
          total: res.total,
        };
      }),

    search: meilisearch.query
      .role("viewer")
      .displayName("Search Index")
      .description("Run a full-text search query against a Meilisearch index")
      .input(
        z.object({
          indexUid: z.string().min(1),
          query: z.string().default(""),
          filter: z.string().optional(),
          facets: z.array(z.string()).optional(),
          sort: z.array(z.string()).optional(),
          limit: z.number().int().min(1).max(1000).default(20),
          offset: z.number().int().min(0).default(0),
        }),
      )
      .output(
        z.object({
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
      )
      .handler(async ({ ctx, input }) => {
        const res = await ctx.meili.search({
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
      }),

    getSettings: meilisearch.query
      .role("viewer")
      .displayName("Get Index Settings")
      .description("Inspect configuration settings for a Meilisearch index")
      .input(
        z.object({
          indexUid: z.string().min(1),
        }),
      )
      .output(
        z.object({
          indexUid: z.string(),
          settings: z.record(z.string(), z.unknown()),
        }),
      )
      .handler(async ({ ctx, input }) => {
        const indexSettings = await ctx.meili.getSettings({
          indexUid: input.indexUid,
        });
        return {
          indexUid: input.indexUid,
          settings: indexSettings,
        };
      }),

    addDocuments: meilisearch.mutation
      .role("editor")
      .displayName("Add Documents")
      .description("Add or update JSON documents in a Meilisearch index")
      .input(
        z.object({
          indexUid: z.string().min(1),
          documents: z.array(z.record(z.string(), z.unknown())).min(1),
          primaryKey: z.string().min(1).optional(),
        }),
      )
      .output(taskInfoSchema)
      .handler(async ({ ctx, input }) => {
        return ctx.meili.addDocuments({
          indexUid: input.indexUid,
          documents: input.documents,
          primaryKey: input.primaryKey,
        });
      }),

    deleteDocument: meilisearch.mutation
      .role("editor")
      .displayName("Delete Document")
      .description("Delete a single document by ID from a Meilisearch index")
      .input(
        z.object({
          indexUid: z.string().min(1),
          documentId: z.string().min(1),
        }),
      )
      .output(taskInfoSchema)
      .handler(async ({ ctx, input }) => {
        return ctx.meili.deleteDocuments({
          indexUid: input.indexUid,
          documentIds: [input.documentId],
        });
      }),

    createIndex: meilisearch.mutation
      .role("editor")
      .displayName("Create Index")
      .description("Create a new Meilisearch index")
      .input(
        z.object({
          uid: z
            .string()
            .min(1)
            .regex(
              /^[a-zA-Z0-9_-]+$/,
              "Index UID may only contain letters, numbers, hyphens, and underscores",
            ),
          primaryKey: z.string().min(1).optional(),
        }),
      )
      .output(taskInfoSchema)
      .handler(async ({ ctx, input }) => {
        return ctx.meili.createIndex({
          uid: input.uid,
          primaryKey: input.primaryKey,
        });
      }),
  },
});

export default plugin;
