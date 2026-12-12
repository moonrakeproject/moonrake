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
  jetstreamEnabled: z.boolean().default(true).meta({
    title: "JetStream Enabled",
    description: "Enable JetStream persistence engine",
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

const NATS_CONFIG_TEMPLATE = [
  "port: 4222",
  "http_port: 8222",
  "max_payload: {{ .settings.maxPayloadKb }}KB",
  "authorization {",
  '  token: "{{ .secrets.token }}"',
  "}",
  "{{ if .settings.jetstreamEnabled -}}",
  "jetstream {",
  "  store_dir: /data/jetstream",
  "  max_mem: {{ .settings.maxMemoryMb }}M",
  "  max_file: {{ .settings.maxStorageGb }}G",
  "}",
  "{{ end -}}",
  "",
].join("\n");

interface ResolveNatsOptionsArgs {
  readonly serviceHost: string;
  readonly outputs: Readonly<Record<string, string | undefined>>;
}

function resolveNatsOptions(args: ResolveNatsOptionsArgs): ConnectionOptions {
  const explicitToken = args.outputs["NATS_TOKEN"]?.trim() || undefined;
  const natsUrl = args.outputs["NATS_URL"];
  if (natsUrl && natsUrl.trim().length > 0) {
    try {
      const parsed = new URL(natsUrl);
      const urlUser = parsed.username
        ? decodeURIComponent(parsed.username)
        : undefined;
      const urlPass = parsed.password
        ? decodeURIComponent(parsed.password)
        : undefined;
      const token =
        explicitToken ?? (urlUser && !urlPass ? urlUser : undefined);
      return {
        servers: `nats://${parsed.hostname}:${parsed.port || "4222"}`,
        ...(token
          ? { token }
          : {
              ...(urlUser ? { user: urlUser } : {}),
              ...(urlPass ? { pass: urlPass } : {}),
            }),
        timeout: 5000,
      };
    } catch {
      return {
        servers: natsUrl,
        ...(explicitToken ? { token: explicitToken } : {}),
        timeout: 5000,
      };
    }
  }

  const host = args.outputs["NATS_HOST"] || args.serviceHost || "127.0.0.1";
  const port = args.outputs["NATS_PORT"] ?? "4222";
  return {
    servers: `nats://${host}:${port}`,
    ...(explicitToken ? { token: explicitToken } : {}),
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
  workload: {
    kind: "stateful",
    image: "nats:{{ .settings.version }}-alpine",
    ports: [
      { name: "client", port: 4222 },
      { name: "monitor", port: 8222 },
    ],
    secrets: {
      token: { generate: "alphanumeric", length: 32 },
    },
    files: [
      {
        path: "/etc/nats/nats.conf",
        secret: true,
        content: NATS_CONFIG_TEMPLATE,
      },
    ],
    args: ["-c", "/etc/nats/nats.conf"],
    volumes: [
      {
        name: "jetstream",
        mountPath: "/data/jetstream",
        size: "{{ .settings.storageSize }}",
        when: ".jetstreamEnabled",
      },
    ],
    probes: {
      readiness: {
        httpGet: { path: "/healthz", port: "monitor" },
        initialDelaySeconds: 3,
        periodSeconds: 10,
      },
    },
  },
  settings: natsSettings,
  outputs: {
    NATS_HOST: {
      description: "Cluster DNS hostname for NATS",
      value: "{{ .service.host }}",
    },
    NATS_PORT: {
      description: "NATS client TCP port",
      value: "{{ .service.port.client }}",
    },
    NATS_MONITOR_URL: {
      description: "NATS HTTP monitoring endpoint URL",
      value: "http://{{ .outputs.NATS_HOST }}:{{ .service.port.monitor }}",
    },
    NATS_TOKEN: {
      description: "NATS client authentication token",
      sensitive: true,
      value: "{{ .secrets.token }}",
    },
    NATS_URL: {
      description: "Authenticated NATS connection URL",
      sensitive: true,
      value:
        "nats://{{ .outputs.NATS_TOKEN }}@{{ .outputs.NATS_HOST }}:{{ .outputs.NATS_PORT }}",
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
