import { escapeIdentifier } from "pg";
import { z } from "zod";
import { postgres } from "../../../components/postgres/index.ts";
import { readRowInt } from "./list.ts";

export const browse = postgres.query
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
    const qualified = `${escapeIdentifier(input.schema)}.${escapeIdentifier(input.table)}`;
    const orderClause = input.orderBy
      ? ` ORDER BY ${escapeIdentifier(input.orderBy)} ${input.orderDirection === "desc" ? "DESC" : "ASC"}`
      : "";

    return ctx.withPg(async (client) => {
      const countRes = await client.query<Record<string, unknown>>(
        `SELECT COUNT(*)::bigint AS total_rows FROM ${qualified}`,
      );
      const firstCountRow = countRes.rows[0];
      const totalRows = firstCountRow
        ? readRowInt(firstCountRow, "total_rows")
        : 0;

      const start = performance.now();
      const dataRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM ${qualified}${orderClause} LIMIT $1 OFFSET $2`,
        [input.limit, input.offset],
      );

      return {
        schema: input.schema,
        table: input.table,
        columns: dataRes.fields.map((f) => f.name),
        rows: dataRes.rows,
        totalRows,
        limit: input.limit,
        offset: input.offset,
        durationMs: Math.round((performance.now() - start) * 100) / 100,
      };
    });
  });
