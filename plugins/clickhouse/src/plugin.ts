import { definePlugin } from "@moonrake/plugin";
import { z } from "zod";
import { clickhouseClient } from "./clickhouse_client.ts";
import { clickhouse } from "./component.ts";

const queryStatisticsSchema = z.object({
  elapsed: z.number(),
  rows_read: z.number(),
  bytes_read: z.number(),
});

const queryResultSchema = z.object({
  columns: z.array(
    z.object({
      name: z.string(),
      type: z.string(),
    }),
  ),
  rows: z.array(z.record(z.string(), z.unknown())),
  rowCount: z.number(),
  statistics: queryStatisticsSchema,
});

const tableSizeSchema = z.object({
  database: z.string(),
  table: z.string(),
  rows: z.number(),
  bytes_on_disk: z.number(),
  data_uncompressed_bytes: z.number(),
  compression_ratio: z.number(),
  parts_count: z.number(),
});

export const plugin = definePlugin({
  name: "clickhouse",
  displayName: "ClickHouse",
  description:
    "Managed ClickHouse OLAP component with SQL Console and table storage analytics",
  version: "0.1.0",
  icon: "database",
  repository: "https://github.com/moonrakeproject/plugin-clickhouse",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-clickhouse:0.1.0",
    port: 8080,
  },
  components: {
    clickhouse,
  },
  actions: {
    query: clickhouse.query
      .role("viewer")
      .displayName("Run Read-Only Query")
      .description(
        "Execute a read-only SQL query against ClickHouse (enforces readonly=1)",
      )
      .input(
        z.object({
          sql: z.string().min(1).describe("Read-only SQL query to execute"),
          database: z.string().optional().describe("Optional target database"),
          limit: z
            .number()
            .int()
            .min(1)
            .max(10000)
            .optional()
            .describe("Optional maximum number of rows returned"),
        }),
      )
      .output(queryResultSchema)
      .handler(async ({ ctx, input }) =>
        clickhouseClient.query({
          connection: ctx.connection,
          sql: input.sql,
          database: input.database,
          limit: input.limit,
          signal: ctx.signal,
        }),
      ),

    execute: clickhouse.mutation
      .role("editor")
      .displayName("Execute SQL Statement")
      .description(
        "Execute a mutating DDL or DML SQL statement against ClickHouse",
      )
      .input(
        z.object({
          sql: z.string().min(1).describe("SQL statement to execute"),
          database: z.string().optional().describe("Optional target database"),
        }),
      )
      .output(queryResultSchema)
      .handler(async ({ ctx, input }) =>
        clickhouseClient.execute({
          connection: ctx.connection,
          sql: input.sql,
          database: input.database,
          signal: ctx.signal,
        }),
      ),

    tableSizes: clickhouse.query
      .role("viewer")
      .displayName("Table Sizes")
      .description(
        "Inspect active table storage sizes, compression ratios, and part counts from system.parts",
      )
      .input(
        z
          .object({
            database: z
              .string()
              .optional()
              .describe("Optional database filter"),
            includeSystem: z
              .boolean()
              .default(false)
              .describe("Include ClickHouse system databases"),
          })
          .optional(),
      )
      .output(
        z.object({
          tables: z.array(tableSizeSchema),
          totalBytesOnDisk: z.number(),
          totalUncompressedBytes: z.number(),
          totalRows: z.number(),
        }),
      )
      .handler(async ({ ctx, input }) =>
        clickhouseClient.getTableSizes({
          connection: ctx.connection,
          database: input?.database,
          includeSystem: input?.includeSystem ?? false,
          signal: ctx.signal,
        }),
      ),
  },
  permissions: [],
});

export default plugin;
