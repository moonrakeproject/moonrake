import { k8s } from "@moonrake/kubernetes";
import { defineComponent, PluginError, resource } from "@moonrake/plugin";
import { Client, type ClientConfig } from "pg";
import { cnpgSettings, settings } from "./settings.ts";

export const PG_CONNECT_TIMEOUT_MS = 5000;
export const PG_QUERY_TIMEOUT_MS = 30000;

export interface ResolvePgConfigArgs {
  readonly serviceHost: string;
  readonly settings: {
    readonly database: string;
    readonly username: string;
  };
  readonly outputs: Readonly<Record<string, string | undefined>>;
}

export function resolvePgConfig(args: ResolvePgConfigArgs): ClientConfig {
  const timeouts: Pick<
    ClientConfig,
    "connectionTimeoutMillis" | "query_timeout"
  > = {
    connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
    query_timeout: PG_QUERY_TIMEOUT_MS,
  };
  const databaseUrl = args.outputs["DATABASE_URL"];
  if (databaseUrl && databaseUrl.trim().length > 0) {
    return { connectionString: databaseUrl, ...timeouts };
  }
  const parsedPort = Number.parseInt(args.outputs["PGPORT"] ?? "5432", 10);
  return {
    host: args.outputs["PGHOST"] || args.serviceHost || "127.0.0.1",
    port: Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 5432,
    database: args.outputs["PGDATABASE"] ?? args.settings.database,
    user: args.outputs["PGUSER"] ?? args.settings.username,
    password: args.outputs["PGPASSWORD"] ?? "",
    ...timeouts,
  };
}

export interface PgClientLike {
  connect(): Promise<unknown>;
  end(): Promise<void>;
  on(event: "error", listener: (err: Error) => void): unknown;
}

export interface CreateWithPgArgs<TClient extends PgClientLike> {
  readonly config: ClientConfig;
  readonly signal: AbortSignal;
  readonly createClient: (config: ClientConfig) => TClient;
}

export function createWithPg<TClient extends PgClientLike>(
  args: CreateWithPgArgs<TClient>,
): <T>(fn: (client: TClient) => Promise<T>) => Promise<T> {
  return async <T>(fn: (client: TClient) => Promise<T>): Promise<T> => {
    if (args.signal.aborted) {
      throw new PluginError("UNAVAILABLE", "Request aborted");
    }
    const client = args.createClient(args.config);
    let connectionError: unknown;
    client.on("error", (err) => {
      if (connectionError === undefined) {
        connectionError = err;
      }
    });
    let endPromise: Promise<void> | undefined;
    const endClient = (): Promise<void> => {
      if (endPromise === undefined) {
        try {
          endPromise = client.end().catch(() => undefined);
        } catch {
          endPromise = Promise.resolve();
        }
      }
      return endPromise;
    };
    const onAbort = () => {
      void endClient();
    };
    args.signal.addEventListener("abort", onAbort, { once: true });
    try {
      await client.connect();
      if (args.signal.aborted) {
        throw new PluginError("UNAVAILABLE", "Request aborted");
      }
      return await fn(client);
    } catch (err) {
      throw connectionError ?? err;
    } finally {
      args.signal.removeEventListener("abort", onAbort);
      await endClient();
    }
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
    const withPg = createWithPg({
      config,
      signal: ctx.signal,
      createClient: (cfg) => new Client(cfg),
    });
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
