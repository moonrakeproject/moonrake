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
import { type NatsConnector, natsClient } from "./nats_client.ts";

export interface CreateNatsPluginArgs {
  readonly connector?: NatsConnector;
}

const natsSettings = defineSettings(
  z.object({
    version: z
      .enum(["2.10", "2.11"])
      .default("2.11")
      .describe("NATS server version"),
    jetstreamEnabled: z
      .boolean()
      .default(true)
      .describe("Enable JetStream persistence engine (-js)"),
    maxMemoryMb: z
      .number()
      .int()
      .min(32)
      .max(65536)
      .default(256)
      .describe("JetStream maximum in-memory storage (MB)"),
    maxStorageGb: z
      .number()
      .int()
      .min(1)
      .max(1024)
      .default(10)
      .describe("JetStream maximum file storage (GB)"),
    storageSize: z
      .string()
      .default("10Gi")
      .describe("Persistent volume size for JetStream store (e.g. 10Gi)"),
    maxPayloadKb: z
      .number()
      .int()
      .min(64)
      .max(65536)
      .default(1024)
      .describe("Maximum NATS message payload size (KB)"),
    username: z
      .string()
      .min(1)
      .max(63)
      .default("nats")
      .describe("Client authentication username"),
  }),
  {
    version: { widget: "select", group: "Runtime", order: 1 },
    username: { widget: "text", group: "Authentication", order: 2 },
    jetstreamEnabled: { widget: "switch", group: "JetStream", order: 3 },
    maxMemoryMb: {
      widget: "number",
      group: "JetStream",
      order: 4,
      unit: "MB",
    },
    maxStorageGb: {
      widget: "number",
      group: "JetStream",
      order: 5,
      unit: "GB",
    },
    storageSize: {
      widget: "text",
      group: "Storage",
      order: 6,
      placeholder: "10Gi",
    },
    maxPayloadKb: {
      widget: "number",
      group: "Limits",
      order: 7,
      unit: "KB",
    },
  },
);

const natsComponentType = defineComponentType({
  id: "nats",
  displayName: "NATS",
  description: "Managed NATS & JetStream messaging broker",
  schemaVersion: 1,
  settings: natsSettings,
  chart: "charts/nats",
  outputs: [
    defineOutput({
      name: "NATS_HOST",
      description: "Cluster DNS hostname for NATS",
      sensitive: false,
      source: "service:{{.instance}}:host",
    }),
    defineOutput({
      name: "NATS_PORT",
      description: "NATS client TCP port",
      sensitive: false,
      source: "service:{{.instance}}:port:client",
    }),
    defineOutput({
      name: "NATS_USER",
      description: "NATS client username",
      sensitive: false,
      source: "secret:{{.instance}}-auth:username",
    }),
    defineOutput({
      name: "NATS_PASSWORD",
      description: "NATS client password",
      sensitive: true,
      source: "secret:{{.instance}}-auth:password",
    }),
    defineOutput({
      name: "NATS_URL",
      description: "Authenticated NATS connection URL",
      sensitive: true,
      source:
        "template:nats://{{.outputs.NATS_USER}}:{{.outputs.NATS_PASSWORD}}@{{.outputs.NATS_HOST}}:{{.outputs.NATS_PORT}}",
    }),
  ],
});

const streamSummarySchema = z.object({
  name: z.string(),
  subjects: z.array(z.string()),
  messages: z.number().int(),
  bytes: z.number().int(),
  consumers: z.number().int(),
  retention: z.string(),
  storage: z.string(),
  firstSeq: z.number().int(),
  lastSeq: z.number().int(),
  created: z.string(),
});

const consumerSummarySchema = z.object({
  name: z.string(),
  stream: z.string(),
  durableName: z.string(),
  filterSubject: z.string(),
  ackPolicy: z.string(),
  deliverPolicy: z.string(),
  numPending: z.number().int(),
  numAckPending: z.number().int(),
  numRedelivered: z.number().int(),
  created: z.string(),
});

const messageEventSchema = z.object({
  subject: z.string(),
  payload: z.string(),
  headers: z.record(z.string(), z.string()),
  timestamp: z.string(),
});

function createNatsPlugin(args: CreateNatsPluginArgs = {}): PluginDefinition {
  const connector = args.connector ?? natsClient.createDefaultConnector();

  const listStreamsAction = defineAction({
    id: "list-streams",
    displayName: "List Streams",
    description: "List JetStream streams and message/storage statistics",
    componentTypes: ["nats"],
    role: "viewer",
    mutating: false,
    input: z.object({}),
    output: z.object({
      streams: z.array(streamSummarySchema),
    }),
    handler: async (ctx) => {
      const client = await connector.connect(
        natsClient.resolveConnectionConfig(ctx),
      );
      try {
        const streams = await client.listStreams();
        return {
          streams: streams.map((s) => ({
            ...s,
            subjects: [...s.subjects],
          })),
        };
      } finally {
        await client.close();
      }
    },
  });

  const listConsumersAction = defineAction({
    id: "list-consumers",
    displayName: "List Consumers",
    description: "List JetStream consumers for a specific stream",
    componentTypes: ["nats"],
    role: "viewer",
    mutating: false,
    input: z.object({
      stream: z.string().min(1),
    }),
    output: z.object({
      stream: z.string(),
      consumers: z.array(consumerSummarySchema),
    }),
    handler: async (ctx, input) => {
      const client = await connector.connect(
        natsClient.resolveConnectionConfig(ctx),
      );
      try {
        const consumers = await client.listConsumers(input.stream);
        return {
          stream: input.stream,
          consumers: [...consumers],
        };
      } finally {
        await client.close();
      }
    },
  });

  const createStreamAction = defineAction({
    id: "create-stream",
    displayName: "Create Stream",
    description: "Create a new JetStream stream",
    componentTypes: ["nats"],
    role: "editor",
    mutating: true,
    input: z.object({
      name: z
        .string()
        .min(1)
        .max(64)
        .regex(
          /^[A-Za-z0-9_-]+$/,
          "Stream name must be alphanumeric, '-', or '_'",
        ),
      subjects: z.array(z.string().min(1)).min(1),
      retention: z.enum(["limits", "interest", "workqueue"]).default("limits"),
      storage: z.enum(["file", "memory"]).default("file"),
      maxMsgs: z.number().int().min(-1).optional(),
      maxBytes: z.number().int().min(-1).optional(),
    }),
    output: streamSummarySchema,
    handler: async (ctx, input) => {
      const client = await connector.connect(
        natsClient.resolveConnectionConfig(ctx),
      );
      try {
        const created = await client.createStream({
          name: input.name,
          subjects: input.subjects,
          retention: input.retention,
          storage: input.storage,
          maxMsgs: input.maxMsgs,
          maxBytes: input.maxBytes,
        });
        return {
          ...created,
          subjects: [...created.subjects],
        };
      } finally {
        await client.close();
      }
    },
  });

  const publishAction = defineAction({
    id: "publish",
    displayName: "Publish Message",
    description: "Publish a message to a NATS subject with optional headers",
    componentTypes: ["nats"],
    role: "editor",
    mutating: true,
    input: z.object({
      subject: z.string().min(1),
      payload: z.string(),
      headers: z.record(z.string(), z.string()).optional(),
    }),
    output: z.object({
      subject: z.string(),
      bytes: z.number().int(),
      publishedAt: z.string(),
    }),
    handler: async (ctx, input) => {
      const client = await connector.connect(
        natsClient.resolveConnectionConfig(ctx),
      );
      try {
        const result = await client.publish({
          subject: input.subject,
          payload: input.payload,
          headers: input.headers,
        });
        return {
          subject: input.subject,
          bytes: result.bytes,
          publishedAt: new Date().toISOString(),
        };
      } finally {
        await client.close();
      }
    },
  });

  const watchSubjectAction = defineAction({
    id: "watch-subject",
    displayName: "Watch Subject",
    description:
      "Subscribe to a NATS subject pattern (e.g. orders.>) and stream live messages",
    componentTypes: ["nats"],
    role: "viewer",
    mutating: false,
    streaming: true,
    input: z.object({
      subject: z.string().min(1),
    }),
    output: messageEventSchema,
    async *handler(ctx, input) {
      if (ctx.signal.aborted) {
        return;
      }

      const client = await connector.connect(
        natsClient.resolveConnectionConfig(ctx),
      );
      const sub = client.subscribe(input.subject);

      const onAbort = () => {
        sub.unsubscribe();
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      try {
        for await (const msg of sub) {
          if (ctx.signal.aborted) {
            break;
          }
          yield {
            event: "message",
            data: {
              subject: msg.subject,
              payload: msg.payload,
              headers: { ...msg.headers },
              timestamp: msg.timestamp,
            },
          };
        }
      } finally {
        ctx.signal.removeEventListener("abort", onAbort);
        sub.unsubscribe();
        await client.close();
      }
    },
  });

  const streamsPanel = definePanel({
    id: "streams",
    title: "Streams & Subjects",
    componentTypes: ["nats"],
    entrypoint: "src/panels/streams.tsx",
    requiredAction: "list-streams",
  });

  return definePlugin({
    name: "nats",
    displayName: "NATS",
    description:
      "Managed NATS JetStream messaging with stream explorer, publisher, and live subject watcher",
    version: "0.1.0",
    repository: "https://github.com/moonrakeproject/plugin-nats",
    componentTypes: [natsComponentType],
    actions: [
      listStreamsAction,
      listConsumersAction,
      createStreamAction,
      publishAction,
      watchSubjectAction,
    ],
    panels: [streamsPanel],
    backend: {
      chart: "charts/backend",
      port: 8080,
    },
  });
}

export const natsPlugin = {
  create: createNatsPlugin,
};

export const plugin = createNatsPlugin();

export default plugin;
