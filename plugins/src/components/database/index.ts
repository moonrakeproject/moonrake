import { k8s } from "@moonrake/kubernetes";
import { defineComponent, PluginError, resource } from "@moonrake/plugin";
import { Client, type ClientConfig } from "pg";
import { cnpgSettings, settings } from "./settings.ts";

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

export const database = defineComponent({
  displayName: "Database",
  icon: "database",
  description: "Managed PostgreSQL relational database",
  provision: [
    k8s.manifests("./src/components/database/cnpg.yaml", {
      id: "cnpg",
      displayName: "CloudNativePG (HA)",
      description:
        "High-availability PostgreSQL cluster managed by the CNCF CloudNativePG operator",
      crds: [{ apiVersion: "postgresql.cnpg.io/v1", kind: "Cluster" }],
      podSelector: { "cnpg.io/cluster": "{{ .instance }}" },
      settings: cnpgSettings,
      outputs: {
        PGHOST: {
          description: "Read-write Service DNS hostname for CloudNativePG",
          value: "{{ .instance }}-rw.{{ .namespace }}.svc",
        },
        PGPORT: {
          description: "TCP port for PostgreSQL",
          value: "5432",
        },
        PGDATABASE: {
          description: "Default database name",
          value: "{{ .settings.database }}",
        },
        PGUSER: {
          description: "PostgreSQL username",
          value: "{{ .settings.username }}",
        },
        PGPASSWORD: k8s.secret("{{ .instance }}-app", "password", {
          description: "PostgreSQL password managed by CloudNativePG",
        }),
        DATABASE_URL: k8s.secret("{{ .instance }}-app", "uri", {
          description: "PostgreSQL connection URI managed by CloudNativePG",
        }),
      },
    }),
    resource.database({
      id: "core",
      displayName: "Standard PostgreSQL",
      description:
        "Single-instance PostgreSQL container managed by the runtime",
      engine: "postgres",
      version: "{{ .settings.version }}",
      database: "{{ .settings.database }}",
      username: "{{ .settings.username }}",
      storageSize: "{{ .settings.storageSize }}",
      cpu: "{{ .settings.cpu }}",
      memory: "{{ .settings.memory }}",
      maxConnections: "{{ .settings.maxConnections }}",
      sharedBuffers: "{{ .settings.sharedBuffers }}",
      settings,
    }),
  ],
  settings,
  outputs: {
    PGHOST: {
      description: "Cluster DNS hostname for PostgreSQL",
      value: "{{ .resource.host }}",
    },
    PGPORT: {
      description: "TCP port for PostgreSQL",
      value: "{{ .resource.port }}",
    },
    PGDATABASE: {
      description: "Default database name",
      value: "{{ .resource.database }}",
    },
    PGUSER: {
      description: "PostgreSQL username",
      value: "{{ .resource.username }}",
    },
    PGPASSWORD: {
      description: "PostgreSQL password",
      sensitive: true,
      value: "{{ .resource.password }}",
    },
    DATABASE_URL: {
      description: "PostgreSQL connection URI",
      sensitive: true,
      value: "{{ .resource.url }}",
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
