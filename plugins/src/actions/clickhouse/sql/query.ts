import { z } from "zod";
import { clickhouse } from "../../../components/clickhouse/index.ts";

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
  .handler(async ({ ctx, input }) => {
    const resultSet = await ctx.ch.query({
      query: input.sql.trim().replace(/;+\s*$/, ""),
      format: "JSON",
      clickhouse_settings: {
        readonly: "1",
        ...(input.limit !== undefined
          ? {
              max_result_rows: String(input.limit),
              result_overflow_mode: "break",
            }
          : {}),
      },
      abort_signal: ctx.signal,
    });
    const payload = await resultSet.json<Record<string, unknown>>();
    const rows = payload.data;
    return {
      columns: payload.meta ?? [],
      rows,
      rowCount: payload.rows ?? rows.length,
      statistics: payload.statistics ?? {
        elapsed: 0,
        rows_read: 0,
        bytes_read: 0,
      },
    };
  });
