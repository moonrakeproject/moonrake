import { z } from "zod";
import { clickhouse } from "../../../components/clickhouse/index.ts";
import { queryResultSchema } from "./query.ts";

export const execute = clickhouse.mutation
  .role("editor")
  .displayName("Execute SQL Statement")
  .description("Execute a mutating DDL or DML SQL statement against ClickHouse")
  .input(
    z.object({
      sql: z.string().min(1).describe("SQL statement to execute"),
    }),
  )
  .output(queryResultSchema)
  .handler(async ({ ctx, input }) => {
    const result = await ctx.ch.command({
      query: input.sql.trim().replace(/;+\s*$/, ""),
      abort_signal: ctx.signal,
    });
    const elapsedNs = Number(result.summary?.elapsed_ns ?? 0);
    return {
      columns: [],
      rows: [],
      rowCount: 0,
      statistics: {
        elapsed:
          Number.isFinite(elapsedNs) && elapsedNs > 0
            ? elapsedNs / 1_000_000_000
            : 0,
        rows_read: Number(result.summary?.read_rows ?? 0) || 0,
        bytes_read: Number(result.summary?.read_bytes ?? 0) || 0,
      },
    };
  });
