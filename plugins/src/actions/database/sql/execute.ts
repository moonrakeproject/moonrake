import { z } from "zod";
import { database } from "../../../components/database/index.ts";
import { assertNonBlankSql } from "./query.ts";

export const execute = database.mutation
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
    return ctx.withPg(async (client) => {
      const start = performance.now();
      const res = await client.query<Record<string, unknown>>(sql);
      return {
        columns: res.fields.map((f) => f.name),
        rows: res.rows,
        rowCount: res.rowCount ?? res.rows.length,
        durationMs: Math.round((performance.now() - start) * 100) / 100,
        command: res.command ?? "",
      };
    });
  });
