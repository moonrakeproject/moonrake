import { definePlugin, PluginError } from "@moonrake/plugin";
import { z } from "zod";
import { postgres } from "./component.ts";
import {
  type K8sJobsClient,
  type K8sJobsClientFactory,
  k8sJobs,
} from "./k8s_jobs.ts";
import { type PgQueryResult, type PgRunner, pgClient } from "./pg_client.ts";

export interface CreatePostgresPluginArgs {
  readonly pgRunner?: PgRunner;
  readonly jobsClient?: K8sJobsClient;
  readonly jobsClientFactory?: K8sJobsClientFactory;
}

interface RunPgQueryArgs {
  readonly sql: string;
  readonly params?: readonly unknown[];
  readonly readOnly: boolean;
}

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

const backupJobSchema = z.object({
  jobName: z.string(),
  namespace: z.string(),
  status: z.enum(["pending", "running", "succeeded", "failed"]),
  format: z.enum(["custom", "plain"]),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  active: z.number().int(),
  succeeded: z.number().int(),
  failed: z.number().int(),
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

function readRowInt(row: Record<string, unknown>, key: string): number {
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

function assertNonBlankSql(sql: string): string {
  const trimmed = sql.trim();
  if (trimmed.length === 0) {
    throw new PluginError("BAD_REQUEST", "SQL statement must not be empty");
  }
  return trimmed;
}

function createPostgresPlugin(args: CreatePostgresPluginArgs = {}) {
  const runner = args.pgRunner ?? pgClient.createDefaultRunner();
  const explicitJobsClient = args.jobsClient;
  const resolveJobsClient: K8sJobsClientFactory =
    args.jobsClientFactory ??
    (explicitJobsClient !== undefined
      ? () => explicitJobsClient
      : () => k8sJobs.getClient());

  const withPg = postgres.use(async ({ ctx, next }) => {
    const query = (queryArgs: RunPgQueryArgs): Promise<PgQueryResult> =>
      runner.query({
        connection: ctx.connection,
        sql: queryArgs.sql,
        params: queryArgs.params,
        readOnly: queryArgs.readOnly,
        signal: ctx.signal,
      });

    return next({ pg: { query } });
  });

  const withK8sJobs = postgres.use(async ({ next }) =>
    next({ jobs: resolveJobsClient() }),
  );

  return definePlugin({
    name: "postgres",
    displayName: "PostgreSQL",
    description:
      "Managed PostgreSQL databases with SQL console, table browser, and Kubernetes pg_dump backup jobs",
    version: "0.1.0",
    repository: "https://github.com/moonrakeproject/plugin-postgres",
    backend: {
      image: "ghcr.io/moonrakeproject/plugin-postgres:0.1.0",
      port: 8080,
    },
    components: {
      postgres,
    },
    actions: {
      sql: {
        query: withPg.query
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
            const rows = truncated
              ? res.rows.slice(0, input.maxRows)
              : [...res.rows];

            return {
              columns: [...res.columns],
              rows,
              rowCount: res.rowCount,
              durationMs: res.durationMs,
              command: res.command,
              truncated,
            };
          }),

        execute: withPg.mutation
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
          }),
      },

      tables: {
        list: withPg.query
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
            const params: readonly unknown[] = input.schema
              ? [input.schema]
              : [];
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

            const columnsByKey = new Map<
              string,
              z.output<typeof columnSchema>[]
            >();
            for (const row of columnsRes.rows) {
              const key = `${readRowString(row, "table_schema")}.${readRowString(row, "table_name")}`;
              const list = columnsByKey.get(key) ?? [];
              list.push({
                name: readRowString(row, "column_name"),
                dataType: readRowString(row, "data_type"),
                nullable:
                  readRowString(row, "is_nullable").toUpperCase() === "YES",
                defaultValue: readRowNullableString(row, "column_default"),
                ordinalPosition: readRowInt(row, "ordinal_position"),
              });
              columnsByKey.set(key, list);
            }

            const indexesByKey = new Map<
              string,
              z.output<typeof indexSchema>[]
            >();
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
          }),

        browse: withPg.query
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
          }),
      },

      backups: {
        create: withK8sJobs.mutation
          .role("deployer")
          .displayName("Create Backup")
          .description(
            "Trigger a Kubernetes batch/v1 Job running pg_dump in the component namespace",
          )
          .input(
            z
              .object({
                format: z.enum(["custom", "plain"]).default("custom"),
                label: z.string().max(32).optional(),
              })
              .default({ format: "custom" }),
          )
          .output(backupJobSchema)
          .handler(async ({ ctx, input }) => {
            const pgVersion =
              ctx.settings.version.trim().length > 0
                ? ctx.settings.version.trim()
                : "17";

            return ctx.jobs.createBackupJob({
              namespace: ctx.namespace,
              component: ctx.component,
              pgVersion,
              format: input.format,
              label: input.label,
              signal: ctx.signal,
            });
          }),

        list: withK8sJobs.query
          .role("viewer")
          .displayName("List Backups")
          .description("List Kubernetes pg_dump backup Jobs for this database")
          .output(
            z.object({
              backups: z.array(backupJobSchema),
            }),
          )
          .handler(async ({ ctx }) => {
            const backups = await ctx.jobs.listBackupJobs({
              namespace: ctx.namespace,
              component: ctx.component,
              signal: ctx.signal,
            });
            return { backups: [...backups] };
          }),
      },
    },
    permissions: [
      {
        apiGroups: ["batch"],
        resources: ["jobs"],
        verbs: ["create", "get", "list", "watch"],
      },
    ],
  });
}

export const postgresPlugin = {
  create: createPostgresPlugin,
};

export const plugin = createPostgresPlugin();

export default plugin;
