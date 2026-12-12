import { PluginError } from "@moonrake/plugin";
import { z } from "zod";
import type { WithPg } from "../../middleware.ts";

export function assertNonBlankSql(sql: string): string {
  const trimmed = sql.trim();
  if (trimmed.length === 0) {
    throw new PluginError("BAD_REQUEST", "SQL statement must not be empty");
  }
  return trimmed;
}

export function createSqlQueryAction(withPg: WithPg) {
  return withPg.query
    .role("viewer")
    .displayName("Run SQL Query")
    .description("Execute a read-only SQL query against PostgreSQL")
    .input(
      z.object({
        sql: z.string().min(1),
        readOnly: z.boolean().default(true),
        maxRows: z.number().int().min(1).max(5000).default(500),
      }),
    )
    .output(
      z.object({
        columns: z.array(z.string()),
        rows: z.array(z.record(z.string(), z.unknown())),
        rowCount: z.number().int(),
        durationMs: z.number(),
        command: z.string(),
        truncated: z.boolean(),
      }),
    )
    .handler(async ({ ctx, input }) => {
      const sql = assertNonBlankSql(input.sql);
      const res = await ctx.pg.query({
        sql,
        readOnly: input.readOnly,
      });

      const truncated = res.rows.length > input.maxRows;
      const rows = truncated ? res.rows.slice(0, input.maxRows) : [...res.rows];

      return {
        columns: [...res.columns],
        rows,
        rowCount: res.rowCount,
        durationMs: res.durationMs,
        command: res.command,
        truncated,
      };
    });
}
