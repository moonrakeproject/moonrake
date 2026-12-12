import { defineComponent } from "@moonrake/plugin";
import { z } from "zod";
import { natsClient } from "./nats_client.ts";

export const natsSettings = z.object({
  version: z.enum(["2.10", "2.11"]).default("2.11").meta({
    title: "NATS Version",
    description: "NATS server version",
    widget: "select",
    group: "Runtime",
    order: 1,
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
      widget: "text",
      group: "Authentication",
      order: 2,
    }),
  jetstreamEnabled: z.boolean().default(true).meta({
    title: "JetStream Enabled",
    description: "Enable JetStream persistence engine (-js)",
    widget: "switch",
    group: "JetStream",
    order: 3,
  }),
  maxMemoryMb: z.number().int().min(32).max(65536).default(256).meta({
    title: "Max Memory",
    description: "JetStream maximum in-memory storage (MB)",
    widget: "number",
    group: "JetStream",
    unit: "MB",
    order: 4,
  }),
  maxStorageGb: z.number().int().min(1).max(1024).default(10).meta({
    title: "Max Storage",
    description: "JetStream maximum file storage (GB)",
    widget: "number",
    group: "JetStream",
    unit: "GB",
    order: 5,
  }),
  storageSize: z
    .string()
    .default("10Gi")
    .meta({
      title: "Storage Size",
      description: "Persistent volume size for JetStream store (e.g. 10Gi)",
      examples: ["10Gi", "50Gi"],
      widget: "text",
      group: "Storage",
      placeholder: "10Gi",
      order: 6,
    }),
  maxPayloadKb: z.number().int().min(64).max(65536).default(1024).meta({
    title: "Max Payload",
    description: "Maximum NATS message payload size (KB)",
    widget: "number",
    group: "Limits",
    unit: "KB",
    order: 7,
  }),
});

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
    const connection = natsClient.resolveConnectionConfig(ctx);
    return next({ connection });
  },
});
