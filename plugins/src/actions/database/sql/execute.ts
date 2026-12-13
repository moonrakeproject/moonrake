import { z } from "zod";
import { database } from "../../../components/database/index.ts";
import {
  assertNonBlankSql,
  normalizeQueryResult,
  type SqlQueryClient,
} from "./query.ts";

export interface ExecuteSqlArgs {
  readonly client: SqlQueryClient;
  readonly sql: string;
}

export async function executeSql(args: ExecuteSqlArgs) {
  const sql = assertNonBlankSql(args.sql);
  const start = performance.now();
  const rawRes = await args.client.query(sql);
  const { columns, rows, rowCount, command } = normalizeQueryResult(rawRes);
  return {
    columns,
    rows,
    rowCount,
    durationMs: Math.round((performance.now() - start) * 100) / 100,
    command,
  };
}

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
    return ctx.withPg((client) => executeSql({ client, sql }));
  });
