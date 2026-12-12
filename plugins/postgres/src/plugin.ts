import {
  defineAction,
  defineComponentType,
  defineOutput,
  definePanel,
  definePlugin,
  defineSettings,
  type PluginDefinition,
} from "@moonrake/plugin";
import { z } from "zod";
import { type K8sJobsClient, k8sJobs } from "./k8s_jobs.ts";
import { type PgRunner, pgClient } from "./pg_client.ts";

export interface CreatePostgresPluginArgs {
  readonly pgRunner?: PgRunner;
  readonly jobsClient?: K8sJobsClient;
}

const postgresSettings = defineSettings(
  z.object({
    version: z
      .enum(["15", "16", "17"])
      .default("17")
      .describe("PostgreSQL major version"),
    database: z
      .string()
      .min(1)
      .max(63)
      .default("app")
      .describe("Default database created on initialization"),
    username: z
      .string()
      .min(1)
      .max(63)
      .default("postgres")
      .describe("Primary PostgreSQL superuser role"),
    storageSize: z
      .string()
      .default("10Gi")
      .describe("Persistent volume size (e.g. 10Gi, 50Gi)"),
    maxConnections: z
      .number()
      .int()
      .min(10)
      .max(5000)
      .default(100)
      .describe("Maximum concurrent client connections"),
    sharedBuffers: z
      .string()
      .default("256MB")
      .describe("Memory allocated to PostgreSQL shared buffers"),
    cpu: z
      .string()
      .default("500m")
      .describe("CPU allocation for the PostgreSQL container"),
    memory: z
      .string()
      .default("512Mi")
      .describe("Memory allocation for the PostgreSQL container"),
  }),
  {
    version: { widget: "select", group: "Engine", order: 1 },
    database: {
      widget: "text",
      group: "Database",
      order: 2,
      immutable: true,
    },
    username: {
      widget: "text",
      group: "Database",
      order: 3,
      immutable: true,
    },
    storageSize: {
      widget: "text",
      group: "Storage & Resources",
      order: 4,
      placeholder: "10Gi",
    },
    cpu: {
      widget: "text",
      group: "Storage & Resources",
      order: 5,
      placeholder: "500m",
    },
    memory: {
      widget: "text",
      group: "Storage & Resources",
      order: 6,
      placeholder: "512Mi",
    },
    maxConnections: {
      widget: "number",
      group: "Tuning",
      order: 7,
    },
    sharedBuffers: {
      widget: "text",
      group: "Tuning",
      order: 8,
      placeholder: "256MB",
    },
  },
);

const postgresComponentType = defineComponentType({
  id: "postgres",
  displayName: "PostgreSQL",
  description: "Managed PostgreSQL relational database",
  schemaVersion: 1,
  settings: postgresSettings,
  chart: "charts/postgres",
  outputs: [
    defineOutput({
      name: "PGHOST",
      description: "Cluster DNS hostname for PostgreSQL",
      sensitive: false,
      source: "service:{{.instance}}:host",
    }),
    defineOutput({
      name: "PGPORT",
      description: "TCP port for PostgreSQL",
      sensitive: false,
      source: "service:{{.instance}}:port:postgres",
    }),
    defineOutput({
      name: "PGDATABASE",
      description: "Default database name",
      sensitive: false,
      source: "secret:{{.instance}}-credentials:database",
    }),
    defineOutput({
      name: "PGUSER",
      description: "PostgreSQL username",
      sensitive: false,
      source: "secret:{{.instance}}-credentials:username",
    }),
    defineOutput({
      name: "PGPASSWORD",
      description: "PostgreSQL password",
      sensitive: true,
      source: "secret:{{.instance}}-credentials:password",
    }),
    defineOutput({
      name: "DATABASE_URL",
      description: "PostgreSQL connection URI",
      sensitive: true,
      source:
        "template:postgresql://{{.outputs.PGUSER}}:{{.outputs.PGPASSWORD}}@{{.outputs.PGHOST}}:{{.outputs.PGPORT}}/{{.outputs.PGDATABASE}}",
    }),
  ],
});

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

function createPostgresPlugin(
  args: CreatePostgresPluginArgs = {},
): PluginDefinition {
  const runner = args.pgRunner ?? pgClient.createDefaultRunner();
  const jobs = args.jobsClient ?? k8sJobs.createClient();

  const queryAction = defineAction({
    id: "query",
    displayName: "Run SQL Query",
    description: "Execute a read-only SQL query against PostgreSQL",
    componentTypes: ["postgres"],
    role: "viewer",
    mutating: false,
    input: z.object({
      sql: z.string().min(1),
      readOnly: z.boolean().default(true),
      maxRows: z.number().int().min(1).max(5000).default(500),
    }),
    output: z.object({
      columns: z.array(z.string()),
      rows: z.array(z.record(z.string(), z.unknown())),
      rowCount: z.number().int(),
      durationMs: z.number(),
      command: z.string(),
      truncated: z.boolean(),
    }),
    handler: async (ctx, input) => {
      const connection = pgClient.resolveConnectionConfig(ctx);
      const res = await runner.query({
        connection,
        sql: input.sql,
        readOnly: input.readOnly,
        signal: ctx.signal,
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
    },
  });

  const executeAction = defineAction({
    id: "execute",
    displayName: "Execute Mutating SQL",
    description: "Execute write or DDL SQL statements against PostgreSQL",
    componentTypes: ["postgres"],
    role: "editor",
    mutating: true,
    input: z.object({
      sql: z.string().min(1),
    }),
    output: z.object({
      columns: z.array(z.string()),
      rows: z.array(z.record(z.string(), z.unknown())),
      rowCount: z.number().int(),
      durationMs: z.number(),
      command: z.string(),
    }),
    handler: async (ctx, input) => {
      const connection = pgClient.resolveConnectionConfig(ctx);
      const res = await runner.query({
        connection,
        sql: input.sql,
        readOnly: false,
        signal: ctx.signal,
      });

      return {
        columns: [...res.columns],
        rows: [...res.rows],
        rowCount: res.rowCount,
        durationMs: res.durationMs,
        command: res.command,
      };
    },
  });

  const listTablesAction = defineAction({
    id: "list-tables",
    displayName: "List Tables",
    description:
      "List schemas, tables, columns, indexes, and estimated row counts",
    componentTypes: ["postgres"],
    role: "viewer",
    mutating: false,
    input: z.object({
      schema: z.string().min(1).optional(),
    }),
    output: z.object({
      schemas: z.array(schemaGroupSchema),
    }),
    handler: async (ctx, input) => {
      const connection = pgClient.resolveConnectionConfig(ctx);
      const params: readonly unknown[] = input.schema ? [input.schema] : [];
      const schemaFilter = input.schema
        ? "AND t.table_schema = $1"
        : "AND t.table_schema NOT IN ('pg_catalog', 'information_schema')";

      const tablesRes = await runner.query({
        connection,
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
        signal: ctx.signal,
      });

      const columnsSchemaFilter = input.schema
        ? "WHERE table_schema = $1"
        : "WHERE table_schema NOT IN ('pg_catalog', 'information_schema')";

      const columnsRes = await runner.query({
        connection,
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
        signal: ctx.signal,
      });

      const indexesSchemaFilter = input.schema
        ? "WHERE schemaname = $1"
        : "WHERE schemaname NOT IN ('pg_catalog', 'information_schema')";

      const indexesRes = await runner.query({
        connection,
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
        signal: ctx.signal,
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
    },
  });

  const browseTableAction = defineAction({
    id: "browse-table",
    displayName: "Browse Table",
    description: "Fetch paginated rows from a PostgreSQL table",
    componentTypes: ["postgres"],
    role: "viewer",
    mutating: false,
    input: z.object({
      schema: z.string().min(1).default("public"),
      table: z.string().min(1),
      limit: z.number().int().min(1).max(500).default(50),
      offset: z.number().int().min(0).default(0),
      orderBy: z.string().min(1).optional(),
      orderDirection: z.enum(["asc", "desc"]).default("asc"),
    }),
    output: z.object({
      schema: z.string(),
      table: z.string(),
      columns: z.array(z.string()),
      rows: z.array(z.record(z.string(), z.unknown())),
      totalRows: z.number().int(),
      limit: z.number().int(),
      offset: z.number().int(),
      durationMs: z.number(),
    }),
    handler: async (ctx, input) => {
      const connection = pgClient.resolveConnectionConfig(ctx);
      const qualified = `${pgClient.quoteIdentifier(input.schema)}.${pgClient.quoteIdentifier(input.table)}`;
      const orderClause = input.orderBy
        ? ` ORDER BY ${pgClient.quoteIdentifier(input.orderBy)} ${input.orderDirection === "desc" ? "DESC" : "ASC"}`
        : "";

      const countRes = await runner.query({
        connection,
        sql: `SELECT COUNT(*)::bigint AS total_rows FROM ${qualified}`,
        readOnly: true,
        signal: ctx.signal,
      });
      const firstCountRow = countRes.rows[0];
      const totalRows = firstCountRow
        ? readRowInt(firstCountRow, "total_rows")
        : 0;

      const dataRes = await runner.query({
        connection,
        sql: `SELECT * FROM ${qualified}${orderClause} LIMIT $1 OFFSET $2`,
        params: [input.limit, input.offset],
        readOnly: true,
        signal: ctx.signal,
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
    },
  });

  const backupAction = defineAction({
    id: "backup",
    displayName: "Create Backup",
    description:
      "Trigger a Kubernetes batch/v1 Job running pg_dump in the component namespace",
    componentTypes: ["postgres"],
    role: "deployer",
    mutating: true,
    input: z.object({
      format: z.enum(["custom", "plain"]).default("custom"),
      label: z.string().max(32).optional(),
    }),
    output: backupJobSchema,
    handler: async (ctx, input) => {
      const pgVersion =
        typeof ctx.settings["version"] === "string" &&
        ctx.settings["version"].trim().length > 0
          ? ctx.settings["version"].trim()
          : "17";

      return jobs.createBackupJob({
        namespace: ctx.namespace,
        component: ctx.component,
        pgVersion,
        format: input.format,
        label: input.label,
        signal: ctx.signal,
      });
    },
  });

  const listBackupsAction = defineAction({
    id: "list-backups",
    displayName: "List Backups",
    description: "List Kubernetes pg_dump backup Jobs for this database",
    componentTypes: ["postgres"],
    role: "viewer",
    mutating: false,
    input: z.object({}),
    output: z.object({
      backups: z.array(backupJobSchema),
    }),
    handler: async (ctx) => {
      const backups = await jobs.listBackupJobs({
        namespace: ctx.namespace,
        component: ctx.component,
        signal: ctx.signal,
      });
      return { backups: [...backups] };
    },
  });

  const sqlConsolePanel = definePanel({
    id: "sql-console",
    title: "SQL Console",
    componentTypes: ["postgres"],
    entrypoint: "src/panels/sql-console.tsx",
    requiredAction: "query",
  });

  const tablesPanel = definePanel({
    id: "tables",
    title: "Table Browser",
    componentTypes: ["postgres"],
    entrypoint: "src/panels/tables.tsx",
    requiredAction: "list-tables",
  });

  return definePlugin({
    name: "postgres",
    displayName: "PostgreSQL",
    description:
      "Managed PostgreSQL databases with SQL console, table browser, and Kubernetes pg_dump backup jobs",
    version: "0.1.0",
    repository: "https://github.com/moonrakeproject/plugin-postgres",
    componentTypes: [postgresComponentType],
    actions: [
      queryAction,
      executeAction,
      listTablesAction,
      browseTableAction,
      backupAction,
      listBackupsAction,
    ],
    panels: [sqlConsolePanel, tablesPanel],
    permissions: [
      {
        apiGroups: ["batch"],
        resources: ["jobs"],
        verbs: ["create", "get", "list", "watch"],
      },
    ],
    backend: {
      chart: "charts/backend",
      port: 8080,
    },
  });
}

export const postgresPlugin = {
  create: createPostgresPlugin,
};

export const plugin = createPostgresPlugin();

export default plugin;
