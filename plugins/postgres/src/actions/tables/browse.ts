import { z } from "zod";
import type { WithPg } from "../../middleware.ts";
import { pgClient } from "../../pg_client.ts";
import { readRowInt } from "./list.ts";

export function createTablesBrowseAction(withPg: WithPg) {
  return withPg.query
    .role("viewer")
    .displayName("Browse Table")
    .description("Fetch paginated rows from a PostgreSQL table")
    .input(
      z.object({
        schema: z.string().min(1).default("public"),
        table: z.string().min(1),
        limit: z.number().int().min(1).max(500).default(50),
        offset: z.number().int().min(0).default(0),
        orderBy: z.string().min(1).optional(),
        orderDirection: z.enum(["asc", "desc"]).default("asc"),
      }),
    )
    .output(
      z.object({
        schema: z.string(),
        table: z.string(),
        columns: z.array(z.string()),
        rows: z.array(z.record(z.string(), z.unknown())),
        totalRows: z.number().int(),
        limit: z.number().int(),
        offset: z.number().int(),
        durationMs: z.number(),
      }),
    )
    .handler(async ({ ctx, input }) => {
      const qualified = `${pgClient.quoteIdentifier(input.schema)}.${pgClient.quoteIdentifier(input.table)}`;
      const orderClause = input.orderBy
        ? ` ORDER BY ${pgClient.quoteIdentifier(input.orderBy)} ${input.orderDirection === "desc" ? "DESC" : "ASC"}`
        : "";

      const countRes = await ctx.pg.query({
        sql: `SELECT COUNT(*)::bigint AS total_rows FROM ${qualified}`,
        readOnly: true,
      });
      const firstCountRow = countRes.rows[0];
      const totalRows = firstCountRow
        ? readRowInt(firstCountRow, "total_rows")
        : 0;

      const dataRes = await ctx.pg.query({
        sql: `SELECT * FROM ${qualified}${orderClause} LIMIT $1 OFFSET $2`,
        params: [input.limit, input.offset],
        readOnly: true,
      });

      return {
        schema: input.schema,
        table: input.table,
        columns: [...dataRes.columns],
        rows: [...dataRes.rows],
        totalRows,
        limit: input.limit,
        offset: input.offset,
        durationMs: dataRes.durationMs,
      };
    });
}
