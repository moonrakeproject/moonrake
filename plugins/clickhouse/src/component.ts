import {
  ClickHouseError,
  ClickHouseLogLevel,
  createClient,
} from "@clickhouse/client";
import { defineComponent, PluginError } from "@moonrake/plugin";
import { z } from "zod";

function mapClickHouseError(err: unknown): PluginError {
  if (err instanceof PluginError) return err;
  if (err instanceof ClickHouseError) {
    if (
      err.code === "164" ||
      err.type === "READONLY" ||
      err.code === "497" ||
      err.type === "ACCESS_DENIED"
    ) {
      return new PluginError("FORBIDDEN", err.message, { cause: err });
    }
    if (err.code === "516" || err.type === "AUTHENTICATION_FAILED") {
      return new PluginError("UNAUTHORIZED", err.message, { cause: err });
    }
    if (err.code === "62" || err.type === "SYNTAX_ERROR") {
      return new PluginError("BAD_REQUEST", err.message, { cause: err });
    }
  }
  return PluginError.fromError(err);
}

export const clickhouseSettings = z.object({
  version: z.enum(["24.8", "24.12", "25.1", "25.3"]).default("25.3").meta({
    title: "Version",
    description: "ClickHouse server image version",
    scope: "project",
    group: "Engine",
  }),
  database: z.string().min(1).max(63).default("default").meta({
    title: "Database",
    description: "Default database name created at startup",
    readOnly: true,
    scope: "component",
    group: "Database",
  }),
  username: z.string().min(1).max(63).default("default").meta({
    title: "Username",
    description: "ClickHouse user name",
    readOnly: true,
    scope: "component",
    group: "Database",
  }),
  storageSize: z
    .string()
    .min(1)
    .default("20Gi")
    .meta({
      title: "Storage Size",
      description: "Persistent volume size for table data",
      examples: ["20Gi"],
      scope: "environment",
      group: "Storage",
    }),
  maxMemoryUsageGb: z.number().int().min(1).max(512).default(4).meta({
    title: "Max Memory Usage",
    description: "Maximum memory usage per query in GiB",
    scope: "environment",
    group: "Resources",
    unit: "GiB",
  }),
  cpu: z
    .string()
    .min(1)
    .default("1000m")
    .meta({
      title: "CPU",
      description: "CPU request and limit (e.g. 1000m, 2)",
      examples: ["1000m", "2"],
      scope: "environment",
      group: "Resources",
    }),
  memory: z
    .string()
    .min(1)
    .default("2Gi")
    .meta({
      title: "Memory",
      description: "Memory request and limit (e.g. 2Gi, 8Gi)",
      examples: ["2Gi", "8Gi"],
      scope: "environment",
      group: "Resources",
    }),
});

export const clickhouse = defineComponent({
  displayName: "ClickHouse",
  icon: "database",
  description:
    "Column-oriented analytical database (OLAP) for real-time SQL queries",
  workload: {
    kind: "stateful",
    image: "clickhouse/clickhouse-server:{{ .settings.version }}-alpine",
    ports: [
      { name: "http", port: 8123 },
      { name: "native", port: 9000 },
    ],
    secrets: {
      password: { generate: "alphanumeric", length: 32 },
    },
    env: {
      CLICKHOUSE_DB: "{{ .settings.database }}",
      CLICKHOUSE_USER: "{{ .settings.username }}",
      CLICKHOUSE_PASSWORD: "{{ .secrets.password }}",
      CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT: "1",
    },
    volumes: [
      {
        name: "data",
        mountPath: "/var/lib/clickhouse",
        size: "{{ .settings.storageSize }}",
      },
    ],
    resources: {
      cpu: "{{ .settings.cpu }}",
      memory: "{{ .settings.memory }}",
    },
    probes: {
      readiness: {
        httpGet: { path: "/ping", port: "http" },
      },
    },
  },
  settings: clickhouseSettings,
  outputs: {
    CLICKHOUSE_HOST: {
      value: "{{ .service.host }}",
      description: "Cluster-internal DNS hostname for ClickHouse",
    },
    CLICKHOUSE_HTTP_PORT: {
      value: "{{ .service.port.http }}",
      description: "ClickHouse HTTP interface port",
    },
    CLICKHOUSE_NATIVE_PORT: {
      value: "{{ .service.port.native }}",
      description: "ClickHouse native TCP protocol port",
    },
    CLICKHOUSE_HTTP_URL: {
      value: "http://{{ .service.host }}:{{ .service.port.http }}",
      description: "ClickHouse HTTP interface URL",
    },
    CLICKHOUSE_DATABASE: {
      value: "{{ .settings.database }}",
      description: "Default ClickHouse database name",
    },
    CLICKHOUSE_USER: {
      value: "{{ .settings.username }}",
      description: "ClickHouse username",
    },
    CLICKHOUSE_PASSWORD: {
      value: "{{ .secrets.password }}",
      description: "ClickHouse user password",
      sensitive: true,
    },
  },
  use: async ({ ctx, next }) => {
    const port = ctx.outputs.CLICKHOUSE_HTTP_PORT?.trim() || "8123";
    const host = ctx.outputs.CLICKHOUSE_HOST?.trim() || ctx.serviceHost.trim();
    const url = ctx.outputs.CLICKHOUSE_HTTP_URL?.trim()
      ? new URL(ctx.outputs.CLICKHOUSE_HTTP_URL.trim()).origin
      : host.length > 0
        ? `http://${host}:${port}`
        : ctx.requireOutput("CLICKHOUSE_HOST");
    const ch = createClient({
      url,
      username: ctx.requireOutput("CLICKHOUSE_USER"),
      password: ctx.requireOutput("CLICKHOUSE_PASSWORD"),
      database:
        ctx.outputs.CLICKHOUSE_DATABASE?.trim() || ctx.settings.database,
      log: { level: ClickHouseLogLevel.OFF },
    });
    try {
      return await next({ ch });
    } catch (err) {
      throw mapClickHouseError(err);
    } finally {
      await ch.close();
    }
  },
});
