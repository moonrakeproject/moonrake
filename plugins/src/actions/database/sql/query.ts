import { PluginError } from "@moonrake/plugin";
import { z } from "zod";
import { database } from "../../../components/database/index.ts";

export function assertNonBlankSql(sql: string): string {
  const trimmed = sql.trim();
  if (trimmed.length === 0) {
    throw new PluginError("BAD_REQUEST", "SQL statement must not be empty");
  }
  return trimmed;
}

export const query = database.query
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
    return ctx.withPg(async (client) => {
      const start = performance.now();
      try {
        if (input.readOnly) {
          await client.query("BEGIN TRANSACTION READ ONLY");
        }
        const res = await client.query<Record<string, unknown>>(sql);
        if (input.readOnly) {
          await client.query("COMMIT");
        }
        const durationMs = Math.round((performance.now() - start) * 100) / 100;
        const truncated = res.rows.length > input.maxRows;
        return {
          columns: res.fields.map((f) => f.name),
          rows: truncated ? res.rows.slice(0, input.maxRows) : res.rows,
          rowCount: res.rowCount ?? res.rows.length,
          durationMs,
          command: res.command ?? "",
          truncated,
        };
      } catch (err) {
        if (input.readOnly) {
          await client.query("ROLLBACK").catch(() => undefined);
        }
        throw err;
      }
    });
  });
