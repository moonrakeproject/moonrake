import { z } from "zod";
import type { WithPg } from "../../middleware.ts";
import { assertNonBlankSql } from "./query.ts";

export function createSqlExecuteAction(withPg: WithPg) {
  return withPg.mutation
    .role("editor")
    .displayName("Execute Mutating SQL")
    .description("Execute write or DDL SQL statements against PostgreSQL")
    .input(
      z.object({
        sql: z.string().min(1),
      }),
    )
    .output(
      z.object({
        columns: z.array(z.string()),
        rows: z.array(z.record(z.string(), z.unknown())),
        rowCount: z.number().int(),
        durationMs: z.number(),
        command: z.string(),
      }),
    )
    .handler(async ({ ctx, input }) => {
      const sql = assertNonBlankSql(input.sql);
      const res = await ctx.pg.query({
        sql,
        readOnly: false,
      });

      return {
        columns: [...res.columns],
        rows: [...res.rows],
        rowCount: res.rowCount,
        durationMs: res.durationMs,
        command: res.command,
      };
    });
}
