import { defineComponent, PluginError } from "@moonrake/plugin";
import { Client, type ClientConfig } from "pg";
import { z } from "zod";

export const postgresSettings = z.object({
  version: z.enum(["15", "16", "17"]).default("17").meta({
    title: "PostgreSQL Version",
    description: "PostgreSQL major version",
    group: "Engine",
  }),
  database: z
    .string()
    .min(1)
    .max(63)
    .default("app")
    .meta({
      title: "Database Name",
      description: "Default database created on initialization",
      examples: ["app"],
      readOnly: true,
      group: "Database",
    }),
  username: z
    .string()
    .min(1)
    .max(63)
    .default("postgres")
    .meta({
      title: "Username",
      description: "Primary PostgreSQL superuser role",
      examples: ["postgres"],
      readOnly: true,
      group: "Database",
    }),
  storageSize: z
    .string()
    .default("10Gi")
    .meta({
      title: "Storage Size",
      description: "Persistent volume size (e.g. 10Gi, 50Gi)",
      examples: ["10Gi", "50Gi"],
      group: "Storage & Resources",
    }),
  cpu: z
    .string()
    .default("500m")
    .meta({
      title: "CPU",
      description: "CPU allocation for the PostgreSQL container",
      examples: ["500m", "1000m"],
      group: "Storage & Resources",
    }),
  memory: z
    .string()
    .default("512Mi")
    .meta({
      title: "Memory",
      description: "Memory allocation for the PostgreSQL container",
      examples: ["512Mi", "2Gi"],
      group: "Storage & Resources",
    }),
  maxConnections: z.number().int().min(10).max(5000).default(100).meta({
    title: "Max Connections",
    description: "Maximum concurrent client connections",
    group: "Tuning",
  }),
  sharedBuffers: z
    .string()
    .default("256MB")
    .meta({
      title: "Shared Buffers",
      description: "Memory allocated to PostgreSQL shared buffers",
      examples: ["256MB", "1GB"],
      group: "Tuning",
    }),
});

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
  settings: postgresSettings,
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
      throw PluginError.fromError(err);
    }
  },
});
