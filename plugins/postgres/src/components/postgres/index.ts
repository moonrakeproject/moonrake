import { defineComponent, PluginError } from "@moonrake/plugin";
import { Client, type ClientConfig } from "pg";
import { settings } from "./settings.ts";

interface ResolvePgConfigArgs {
  readonly serviceHost: string;
  readonly settings: {
    readonly database: string;
    readonly username: string;
  };
  readonly outputs: Readonly<Record<string, string | undefined>>;
}

function resolvePgConfig(args: ResolvePgConfigArgs): ClientConfig {
  const databaseUrl = args.outputs["DATABASE_URL"];
  if (databaseUrl && databaseUrl.trim().length > 0) {
    return { connectionString: databaseUrl };
  }
  const parsedPort = Number.parseInt(args.outputs["PGPORT"] ?? "5432", 10);
  return {
    host: args.outputs["PGHOST"] || args.serviceHost || "127.0.0.1",
    port: Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 5432,
    database: args.outputs["PGDATABASE"] ?? args.settings.database,
    user: args.outputs["PGUSER"] ?? args.settings.username,
    password: args.outputs["PGPASSWORD"] ?? "",
  };
}

export const postgres = defineComponent({
  displayName: "PostgreSQL",
  icon: "database",
  description: "Managed PostgreSQL relational database",
  workload: {
    kind: "stateful",
    image: "postgres:{{ .settings.version }}-alpine",
    ports: [{ name: "postgres", port: 5432 }],
    secrets: {
      password: { generate: "alphanumeric", length: 32 },
    },
    args: [
      "postgres",
      "-c",
      "max_connections={{ .settings.maxConnections }}",
      "-c",
      "shared_buffers={{ .settings.sharedBuffers }}",
    ],
    env: {
      POSTGRES_DB: "{{ .settings.database }}",
      POSTGRES_USER: "{{ .settings.username }}",
      POSTGRES_PASSWORD: "{{ .secrets.password }}",
      PGDATA: "/var/lib/postgresql/data/pgdata",
    },
    volumes: [
      {
        name: "data",
        mountPath: "/var/lib/postgresql/data",
        size: "{{ .settings.storageSize }}",
      },
    ],
    resources: {
      cpu: "{{ .settings.cpu }}",
      memory: "{{ .settings.memory }}",
    },
    probes: {
      readiness: {
        exec: [
          "pg_isready",
          "-U",
          "{{ .settings.username }}",
          "-d",
          "{{ .settings.database }}",
        ],
        initialDelaySeconds: 5,
        periodSeconds: 10,
      },
    },
  },
  settings,
  outputs: {
    PGHOST: {
      description: "Cluster DNS hostname for PostgreSQL",
      value: "{{ .service.host }}",
    },
    PGPORT: {
      description: "TCP port for PostgreSQL",
      value: "{{ .service.port.postgres }}",
    },
    PGDATABASE: {
      description: "Default database name",
      value: "{{ .settings.database }}",
    },
    PGUSER: {
      description: "PostgreSQL username",
      value: "{{ .settings.username }}",
    },
    PGPASSWORD: {
      description: "PostgreSQL password",
      sensitive: true,
      value: "{{ .secrets.password }}",
    },
    DATABASE_URL: {
      description: "PostgreSQL connection URI",
      sensitive: true,
      value:
        "postgresql://{{ .outputs.PGUSER }}:{{ .outputs.PGPASSWORD }}@{{ .outputs.PGHOST }}:{{ .outputs.PGPORT }}/{{ .outputs.PGDATABASE }}",
    },
  },
  use: async ({ ctx, next }) => {
    const config = resolvePgConfig(ctx);
    const withPg = async <T>(
      fn: (client: Client) => Promise<T>,
    ): Promise<T> => {
      const client = new Client(config);
      await client.connect();
      try {
        return await fn(client);
      } finally {
        await client.end().catch(() => undefined);
      }
    };
    try {
      return await next({ withPg });
    } catch (err) {
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err.code === "28P01" || err.code === "28000")
      ) {
        const message =
          err instanceof Error
            ? err.message
            : "PostgreSQL authentication failed";
        throw new PluginError("UNAUTHORIZED", message, { cause: err });
      }
      throw PluginError.fromError(err);
    }
  },
});
