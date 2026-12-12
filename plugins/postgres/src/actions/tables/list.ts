import { z } from "zod";
import type { WithPg } from "../../middleware.ts";

const columnSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  nullable: z.boolean(),
  defaultValue: z.string().nullable(),
  ordinalPosition: z.number().int(),
});

const indexSchema = z.object({
  name: z.string(),
  unique: z.boolean(),
  definition: z.string(),
});

const tableSchema = z.object({
  schema: z.string(),
  name: z.string(),
  type: z.string(),
  estimatedRows: z.number().int(),
  columns: z.array(columnSchema),
  indexes: z.array(indexSchema),
});

const schemaGroupSchema = z.object({
  name: z.string(),
  tables: z.array(tableSchema),
});

function readRowString(row: Record<string, unknown>, key: string): string {
  const val = row[key];
  return typeof val === "string"
    ? val
    : val === null || val === undefined
      ? ""
      : String(val);
}

function readRowNullableString(
  row: Record<string, unknown>,
  key: string,
): string | null {
  const val = row[key];
  if (val === null || val === undefined) {
    return null;
  }
  return typeof val === "string" ? val : String(val);
}

export function readRowInt(row: Record<string, unknown>, key: string): number {
  const val = row[key];
  if (typeof val === "number" && Number.isFinite(val)) {
    return Math.max(0, Math.trunc(val));
  }
  if (typeof val === "string") {
    const parsed = Number.parseInt(val, 10);
    if (Number.isFinite(parsed)) {
      return Math.max(0, parsed);
    }
  }
  return 0;
}

export function createTablesListAction(withPg: WithPg) {
  return withPg.query
    .role("viewer")
    .displayName("List Tables")
    .description(
      "List schemas, tables, columns, indexes, and estimated row counts",
    )
    .input(
      z
        .object({
          schema: z.string().min(1).optional(),
        })
        .default({}),
    )
    .output(
      z.object({
        schemas: z.array(schemaGroupSchema),
      }),
    )
    .handler(async ({ ctx, input }) => {
      const params: readonly unknown[] = input.schema ? [input.schema] : [];
      const schemaFilter = input.schema
        ? "AND t.table_schema = $1"
        : "AND t.table_schema NOT IN ('pg_catalog', 'information_schema')";

      const tablesRes = await ctx.pg.query({
        sql: `
          SELECT
            t.table_schema,
            t.table_name,
            t.table_type,
            GREATEST(COALESCE(c.reltuples, 0), 0)::bigint AS estimated_rows
          FROM information_schema.tables t
          LEFT JOIN pg_namespace n ON n.nspname = t.table_schema
          LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = t.table_name
          WHERE t.table_type IN ('BASE TABLE', 'VIEW')
            ${schemaFilter}
          ORDER BY t.table_schema, t.table_name
        `,
        params,
        readOnly: true,
      });

      const columnsSchemaFilter = input.schema
        ? "WHERE table_schema = $1"
        : "WHERE table_schema NOT IN ('pg_catalog', 'information_schema')";

      const columnsRes = await ctx.pg.query({
        sql: `
          SELECT
            table_schema,
            table_name,
            column_name,
            data_type,
            is_nullable,
            column_default,
            ordinal_position
          FROM information_schema.columns
          ${columnsSchemaFilter}
          ORDER BY table_schema, table_name, ordinal_position
        `,
        params,
        readOnly: true,
      });

      const indexesSchemaFilter = input.schema
        ? "WHERE schemaname = $1"
        : "WHERE schemaname NOT IN ('pg_catalog', 'information_schema')";

      const indexesRes = await ctx.pg.query({
        sql: `
          SELECT
            schemaname,
            tablename,
            indexname,
            indexdef
          FROM pg_indexes
          ${indexesSchemaFilter}
          ORDER BY schemaname, tablename, indexname
        `,
        params,
        readOnly: true,
      });

      const columnsByKey = new Map<string, z.output<typeof columnSchema>[]>();
      for (const row of columnsRes.rows) {
        const key = `${readRowString(row, "table_schema")}.${readRowString(row, "table_name")}`;
        const list = columnsByKey.get(key) ?? [];
        list.push({
          name: readRowString(row, "column_name"),
          dataType: readRowString(row, "data_type"),
          nullable: readRowString(row, "is_nullable").toUpperCase() === "YES",
          defaultValue: readRowNullableString(row, "column_default"),
          ordinalPosition: readRowInt(row, "ordinal_position"),
        });
        columnsByKey.set(key, list);
      }

      const indexesByKey = new Map<string, z.output<typeof indexSchema>[]>();
      for (const row of indexesRes.rows) {
        const key = `${readRowString(row, "schemaname")}.${readRowString(row, "tablename")}`;
        const definition = readRowString(row, "indexdef");
        const list = indexesByKey.get(key) ?? [];
        list.push({
          name: readRowString(row, "indexname"),
          unique: /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(definition),
          definition,
        });
        indexesByKey.set(key, list);
      }

      const schemaMap = new Map<string, z.output<typeof tableSchema>[]>();
      for (const row of tablesRes.rows) {
        const schema = readRowString(row, "table_schema");
        const name = readRowString(row, "table_name");
        const key = `${schema}.${name}`;
        const tables = schemaMap.get(schema) ?? [];
        tables.push({
          schema,
          name,
          type: readRowString(row, "table_type") || "BASE TABLE",
          estimatedRows: readRowInt(row, "estimated_rows"),
          columns: columnsByKey.get(key) ?? [],
          indexes: indexesByKey.get(key) ?? [],
        });
        schemaMap.set(schema, tables);
      }

      const schemas = [...schemaMap.entries()].map(([name, tables]) => ({
        name,
        tables,
      }));

      return { schemas };
    });
}
