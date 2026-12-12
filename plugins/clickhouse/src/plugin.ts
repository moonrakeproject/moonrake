import {
  defineAction,
  defineComponentType,
  defineOutput,
  definePanel,
  definePlugin,
  defineSettings,
} from "@moonrake/plugin";
import { z } from "zod";
import { clickhouseClient } from "./clickhouse_client.ts";

const clickhouseSettings = defineSettings(
  z.object({
    version: z
      .enum(["24.8", "24.12", "25.1", "25.3"])
      .default("25.3")
      .describe("ClickHouse server image version"),
    database: z
      .string()
      .min(1)
      .max(63)
      .default("default")
      .describe("Default database name created at startup"),
    username: z
      .string()
      .min(1)
      .max(63)
      .default("default")
      .describe("ClickHouse user name"),
    storageSize: z
      .string()
      .min(1)
      .default("20Gi")
      .describe("Persistent volume size for table data"),
    maxMemoryUsageGb: z
      .number()
      .int()
      .min(1)
      .max(512)
      .default(4)
      .describe("Maximum memory usage per query in GiB"),
    cpu: z
      .string()
      .min(1)
      .default("1000m")
      .describe("CPU request and limit (e.g. 1000m, 2)"),
    memory: z
      .string()
      .min(1)
      .default("2Gi")
      .describe("Memory request and limit (e.g. 2Gi, 8Gi)"),
  }),
  {
    version: {
      widget: "select",
      scope: "project",
      group: "Engine",
      order: 1,
    },
    database: {
      widget: "text",
      scope: "component",
      group: "Database",
      order: 2,
      immutable: true,
    },
    username: {
      widget: "text",
      scope: "component",
      group: "Database",
      order: 3,
      immutable: true,
    },
    storageSize: {
      widget: "text",
      scope: "environment",
      group: "Storage",
      order: 4,
      placeholder: "20Gi",
    },
    maxMemoryUsageGb: {
      widget: "number",
      scope: "environment",
      group: "Resources",
      order: 5,
      unit: "GiB",
    },
    cpu: {
      widget: "text",
      scope: "environment",
      group: "Resources",
      order: 6,
      placeholder: "1000m",
    },
    memory: {
      widget: "text",
      scope: "environment",
      group: "Resources",
      order: 7,
      placeholder: "2Gi",
    },
  },
);

const clickhouseComponentType = defineComponentType({
  id: "clickhouse",
  displayName: "ClickHouse",
  description:
    "Column-oriented analytical database (OLAP) for real-time SQL queries",
  icon: "database",
  schemaVersion: 1,
  settings: clickhouseSettings,
  chart: "charts/clickhouse",
  outputs: [
    defineOutput({
      name: "CLICKHOUSE_HOST",
      description: "Cluster-internal DNS hostname for ClickHouse",
      sensitive: false,
      source: "service:{{.instance}}:host",
    }),
    defineOutput({
      name: "CLICKHOUSE_HTTP_PORT",
      description: "ClickHouse HTTP interface port",
      sensitive: false,
      source: "service:{{.instance}}:port:http",
    }),
    defineOutput({
      name: "CLICKHOUSE_NATIVE_PORT",
      description: "ClickHouse native TCP protocol port",
      sensitive: false,
      source: "service:{{.instance}}:port:native",
    }),
    defineOutput({
      name: "CLICKHOUSE_DATABASE",
      description: "Default ClickHouse database name",
      sensitive: false,
      source: "secret:{{.instance}}-credentials:database",
    }),
    defineOutput({
      name: "CLICKHOUSE_USER",
      description: "ClickHouse username",
      sensitive: false,
      source: "secret:{{.instance}}-credentials:username",
    }),
    defineOutput({
      name: "CLICKHOUSE_PASSWORD",
      description: "ClickHouse user password",
      sensitive: true,
      source: "secret:{{.instance}}-credentials:password",
    }),
    defineOutput({
      name: "CLICKHOUSE_URL",
      description: "Full ClickHouse HTTP connection URL with credentials",
      sensitive: true,
      source:
        "template:http://{{.outputs.CLICKHOUSE_USER}}:{{.outputs.CLICKHOUSE_PASSWORD}}@{{.outputs.CLICKHOUSE_HOST}}:{{.outputs.CLICKHOUSE_HTTP_PORT}}/{{.outputs.CLICKHOUSE_DATABASE}}",
    }),
  ],
});

const queryStatisticsSchema = z.object({
  elapsed: z.number(),
  rows_read: z.number(),
  bytes_read: z.number(),
});

const queryResultSchema = z.object({
  columns: z.array(
    z.object({
      name: z.string(),
      type: z.string(),
    }),
  ),
  rows: z.array(z.record(z.string(), z.unknown())),
  rowCount: z.number(),
  statistics: queryStatisticsSchema,
});

const queryAction = defineAction({
  id: "query",
  displayName: "Run Read-Only Query",
  description:
    "Execute a read-only SQL query against ClickHouse (enforces readonly=1)",
  componentTypes: ["clickhouse"],
  role: "viewer",
  mutating: false,
  input: z.object({
    sql: z.string().min(1).describe("Read-only SQL query to execute"),
    database: z.string().optional().describe("Optional target database"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(10000)
      .optional()
      .describe("Optional maximum number of rows returned"),
  }),
  output: queryResultSchema,
  handler: async (ctx, input) => {
    const connection = clickhouseClient.resolveConnection({
      outputs: ctx.outputs,
      settings: ctx.settings,
    });
    return clickhouseClient.query({
      connection,
      sql: input.sql,
      database: input.database,
      limit: input.limit,
      signal: ctx.signal,
    });
  },
});

const executeAction = defineAction({
  id: "execute",
  displayName: "Execute SQL Statement",
  description: "Execute a mutating DDL or DML SQL statement against ClickHouse",
  componentTypes: ["clickhouse"],
  role: "editor",
  mutating: true,
  input: z.object({
    sql: z.string().min(1).describe("SQL statement to execute"),
    database: z.string().optional().describe("Optional target database"),
  }),
  output: queryResultSchema,
  handler: async (ctx, input) => {
    const connection = clickhouseClient.resolveConnection({
      outputs: ctx.outputs,
      settings: ctx.settings,
    });
    return clickhouseClient.execute({
      connection,
      sql: input.sql,
      database: input.database,
      signal: ctx.signal,
    });
  },
});

const tableSizesAction = defineAction({
  id: "table-sizes",
  displayName: "Table Sizes",
  description:
    "Inspect active table storage sizes, compression ratios, and part counts from system.parts",
  componentTypes: ["clickhouse"],
  role: "viewer",
  mutating: false,
  input: z.object({
    database: z.string().optional().describe("Optional database filter"),
    includeSystem: z
      .boolean()
      .default(false)
      .describe("Include ClickHouse system databases"),
  }),
  output: z.object({
    tables: z.array(
      z.object({
        database: z.string(),
        table: z.string(),
        rows: z.number(),
        bytes_on_disk: z.number(),
        data_uncompressed_bytes: z.number(),
        compression_ratio: z.number(),
        parts_count: z.number(),
      }),
    ),
    totalBytesOnDisk: z.number(),
    totalUncompressedBytes: z.number(),
    totalRows: z.number(),
  }),
  handler: async (ctx, input) => {
    const connection = clickhouseClient.resolveConnection({
      outputs: ctx.outputs,
      settings: ctx.settings,
    });
    return clickhouseClient.getTableSizes({
      connection,
      database: input.database,
      includeSystem: input.includeSystem,
      signal: ctx.signal,
    });
  },
});

const sqlConsolePanel = definePanel({
  id: "sql-console",
  title: "SQL Console",
  icon: "terminal",
  componentTypes: ["clickhouse"],
  entrypoint: "src/panels/sql-console.tsx",
  requiredAction: "query",
});

const tablesPanel = definePanel({
  id: "tables",
  title: "Tables & Sizes",
  icon: "bar-chart",
  componentTypes: ["clickhouse"],
  entrypoint: "src/panels/tables.tsx",
  requiredAction: "table-sizes",
});

export const plugin = definePlugin({
  name: "clickhouse",
  displayName: "ClickHouse",
  description:
    "Managed ClickHouse OLAP component with SQL Console and table storage analytics",
  version: "0.1.0",
  icon: "database",
  repository: "https://github.com/moonrakeproject/plugin-clickhouse",
  componentTypes: [clickhouseComponentType],
  actions: [queryAction, executeAction, tableSizesAction],
  panels: [sqlConsolePanel, tablesPanel],
  permissions: [],
  backend: {
    chart: "charts/backend",
    port: 8080,
  },
});

export default plugin;
