import {
  ClickHouseError,
  ClickHouseLogLevel,
  createClient,
} from "@clickhouse/client";
import { defineComponent, PluginError } from "@moonrake/plugin";
import { settings } from "./settings.ts";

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
  settings,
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
