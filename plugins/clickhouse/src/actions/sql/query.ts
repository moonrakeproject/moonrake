import { z } from "zod";
import { clickhouseClient } from "../../clickhouse_client.ts";
import { clickhouse } from "../../component.ts";

export const queryStatisticsSchema = z.object({
  elapsed: z.number(),
  rows_read: z.number(),
  bytes_read: z.number(),
});

export const queryResultSchema = z.object({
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

export const query = clickhouse.query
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
      client: ctx.client,
      sql: input.sql,
      database: input.database,
      limit: input.limit,
      signal: ctx.signal,
    }),
  );
