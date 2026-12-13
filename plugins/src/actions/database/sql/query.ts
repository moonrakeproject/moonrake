import { PluginError } from "@moonrake/plugin";
import { z } from "zod";
import { database } from "../../../components/database/index.ts";

export interface PgFieldLike {
  readonly name: string;
}

export interface PgQueryResultLike {
  readonly command?: string | null;
  readonly rowCount?: number | null;
  readonly fields?: readonly PgFieldLike[];
  readonly rows?: readonly Record<string, unknown>[];
}

export interface SqlQueryClient {
  query(sql: string): Promise<PgQueryResultLike | readonly PgQueryResultLike[]>;
}

export interface NormalizedSqlResult {
  readonly columns: string[];
  readonly rows: Record<string, unknown>[];
  readonly rowCount: number;
  readonly command: string;
}

export interface RunSqlQueryArgs {
  readonly client: SqlQueryClient;
  readonly sql: string;
  readonly readOnly: boolean;
  readonly maxRows: number;
}

function isQueryResultArray(
  value: PgQueryResultLike | readonly PgQueryResultLike[],
): value is readonly PgQueryResultLike[] {
  return Array.isArray(value);
}

export function normalizeQueryResult(
  rawRes: PgQueryResultLike | readonly PgQueryResultLike[],
): NormalizedSqlResult {
  const results = isQueryResultArray(rawRes) ? rawRes : [rawRes];
  const res = results.at(-1);
  if (!res) {
    return {
      columns: [],
      rows: [],
      rowCount: 0,
      command: "",
    };
  }
  const fields = Array.isArray(res.fields) ? res.fields : [];
  const rows = Array.isArray(res.rows) ? [...res.rows] : [];
  return {
    columns: fields.map((f) => f.name),
    rows,
    rowCount: res.rowCount ?? rows.length,
    command: res.command ?? "",
  };
}

export function assertNonBlankSql(sql: string): string {
  const trimmed = sql.trim();
  if (trimmed.length === 0) {
    throw new PluginError("BAD_REQUEST", "SQL statement must not be empty");
  }
  return trimmed;
}

export async function runSqlQuery(args: RunSqlQueryArgs) {
  const sql = assertNonBlankSql(args.sql);
  const start = performance.now();
  try {
    if (args.readOnly) {
      await args.client.query("BEGIN TRANSACTION READ ONLY");
    }
    const rawRes = await args.client.query(sql);
    if (args.readOnly) {
      await args.client.query("COMMIT");
    }
    const durationMs = Math.round((performance.now() - start) * 100) / 100;
    const { columns, rows, rowCount, command } = normalizeQueryResult(rawRes);
    const truncated = rows.length > args.maxRows;
    return {
      columns,
      rows: truncated ? rows.slice(0, args.maxRows) : rows,
      rowCount,
      durationMs,
      command,
      truncated,
    };
  } catch (err) {
    if (args.readOnly) {
      await args.client.query("ROLLBACK").catch(() => undefined);
    }
    throw err;
  }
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
    return ctx.withPg((client) =>
      runSqlQuery({
        client,
        sql,
        readOnly: input.readOnly,
        maxRows: input.maxRows,
      }),
    );
  });
