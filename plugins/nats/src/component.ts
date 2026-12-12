import { defineComponent, PluginError } from "@moonrake/plugin";
import {
  type ConnectionOptions,
  connect,
  type JetStreamClient,
  type JetStreamManager,
  type NatsConnection,
} from "nats";
import { z } from "zod";

export const natsSettings = z.object({
  version: z.enum(["2.10", "2.11"]).default("2.11").meta({
    title: "NATS Version",
    description: "NATS server version",
    group: "Runtime",
  }),
  username: z
    .string()
    .min(1)
    .max(63)
    .default("nats")
    .meta({
      title: "Username",
      description: "Client authentication username",
      examples: ["nats"],
      group: "Authentication",
    }),
  jetstreamEnabled: z.boolean().default(true).meta({
    title: "JetStream Enabled",
    description: "Enable JetStream persistence engine (-js)",
    group: "JetStream",
  }),
  maxMemoryMb: z.number().int().min(32).max(65536).default(256).meta({
    title: "Max Memory",
    description: "JetStream maximum in-memory storage (MB)",
    group: "JetStream",
    unit: "MB",
  }),
  maxStorageGb: z.number().int().min(1).max(1024).default(10).meta({
    title: "Max Storage",
    description: "JetStream maximum file storage (GB)",
    group: "JetStream",
    unit: "GB",
  }),
  storageSize: z
    .string()
    .default("10Gi")
    .meta({
      title: "Storage Size",
      description: "Persistent volume size for JetStream store (e.g. 10Gi)",
      examples: ["10Gi", "50Gi"],
      group: "Storage",
    }),
  maxPayloadKb: z.number().int().min(64).max(65536).default(1024).meta({
    title: "Max Payload",
    description: "Maximum NATS message payload size (KB)",
    group: "Limits",
    unit: "KB",
  }),
});

interface ResolveNatsOptionsArgs {
  readonly serviceHost: string;
  readonly settings: {
    readonly username: string;
  };
  readonly outputs: Readonly<Record<string, string | undefined>>;
}

function resolveNatsOptions(args: ResolveNatsOptionsArgs): ConnectionOptions {
  const token = args.outputs["NATS_TOKEN"] || undefined;
  const natsUrl = args.outputs["NATS_URL"];
  if (natsUrl && natsUrl.trim().length > 0) {
    try {
      const parsed = new URL(natsUrl);
      const user = parsed.username
        ? decodeURIComponent(parsed.username)
        : args.outputs["NATS_USER"];
      const pass = parsed.password
        ? decodeURIComponent(parsed.password)
        : args.outputs["NATS_PASSWORD"];
      return {
        servers: `nats://${parsed.hostname}:${parsed.port || "4222"}`,
        ...(user ? { user } : {}),
        ...(pass ? { pass } : {}),
        ...(token ? { token } : {}),
        timeout: 5000,
      };
    } catch {
      return { servers: natsUrl, ...(token ? { token } : {}), timeout: 5000 };
    }
  }

  const host = args.outputs["NATS_HOST"] || args.serviceHost || "127.0.0.1";
  const port = args.outputs["NATS_PORT"] ?? "4222";
  const user = args.outputs["NATS_USER"] ?? args.settings.username;
  const pass = args.outputs["NATS_PASSWORD"];
  return {
    servers: `nats://${host}:${port}`,
    ...(user ? { user } : {}),
    ...(pass ? { pass } : {}),
    ...(token ? { token } : {}),
    timeout: 5000,
  };
}

export interface JetStreamContext {
  readonly nc: NatsConnection;
  readonly js: JetStreamClient;
  readonly jsm: JetStreamManager;
}

export const nats = defineComponent({
  displayName: "NATS",
  icon: "radio",
  description: "Managed NATS & JetStream messaging broker",
  chart: "charts/nats",
  settings: natsSettings,
  outputs: {
    NATS_HOST: {
      description: "Cluster DNS hostname for NATS",
      source: "service:{{.instance}}:host",
    },
    NATS_PORT: {
      description: "NATS client TCP port",
      source: "service:{{.instance}}:port:client",
    },
    NATS_USER: {
      description: "NATS client username",
      source: "secret:{{.instance}}-auth:username",
    },
    NATS_PASSWORD: {
      description: "NATS client password",
      sensitive: true,
      source: "secret:{{.instance}}-auth:password",
    },
    NATS_URL: {
      description: "Authenticated NATS connection URL",
      sensitive: true,
      source:
        "template:nats://{{.outputs.NATS_USER}}:{{.outputs.NATS_PASSWORD}}@{{.outputs.NATS_HOST}}:{{.outputs.NATS_PORT}}",
    },
  },
  use: async ({ ctx, next }) => {
    let conn: NatsConnection | undefined;
    const getNats = async (): Promise<NatsConnection> => {
      if (conn === undefined) {
        conn = await connect(resolveNatsOptions(ctx));
      }
      return conn;
    };
    const jetstream = async (): Promise<JetStreamContext> => {
      if (!ctx.settings.jetstreamEnabled) {
        throw new PluginError(
          "PRECONDITION_FAILED",
          "JetStream is disabled in component settings",
        );
      }
      const nc = await getNats();
      return { nc, js: nc.jetstream(), jsm: await nc.jetstreamManager() };
    };
    try {
      return await next({ getNats, jetstream });
    } catch (err) {
      throw PluginError.fromError(err);
    } finally {
      if (conn !== undefined) {
        await conn.close().catch(() => undefined);
      }
    }
  },
});
