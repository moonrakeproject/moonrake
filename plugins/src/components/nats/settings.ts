import { z } from "zod";
import { settingPatterns } from "../validation.ts";

export const settings = z.object({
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
    .regex(settingPatterns.k8sMemory, "Must be a storage size like 10Gi")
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

export const natsSettings = settings;

export const natsHelmSettings = settings.extend({
  version: z.enum(["2.15.3", "2.11.0"]).default("2.15.3").meta({
    title: "NATS Version",
    description: "NATS server version deployed by the official Helm chart",
    group: "Runtime",
  }),
  replicas: z.number().int().min(1).max(7).default(3).meta({
    title: "Cluster Replicas",
    description:
      "Number of NATS cluster nodes (use odd numbers like 3 or 5 for JetStream RAFT)",
    group: "High Availability",
  }),
});
