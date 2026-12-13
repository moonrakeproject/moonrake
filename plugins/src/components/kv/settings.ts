import { z } from "zod";
import { settingPatterns } from "../validation.ts";

export const settings = z.object({
  version: z.enum(["8.1", "8.0", "7.2"]).default("8.1").meta({
    title: "Valkey Version",
    description: "Valkey container image major.minor version",
    group: "Engine",
  }),
  memoryMb: z.number().int().min(32).max(65536).default(256).meta({
    title: "Memory Limit",
    description: "Maximum memory limit in MiB",
    group: "Resources",
    unit: "MiB",
  }),
  maxmemoryPolicy: z
    .enum([
      "noeviction",
      "allkeys-lru",
      "volatile-lru",
      "allkeys-lfu",
      "volatile-lfu",
      "allkeys-random",
      "volatile-random",
      "volatile-ttl",
    ])
    .default("allkeys-lru")
    .meta({
      title: "Maxmemory Policy",
      description: "Eviction policy when maxmemory is reached",
      group: "Resources",
    }),
  persistence: z.enum(["none", "rdb", "aof"]).default("rdb").meta({
    title: "Persistence",
    description: "Data persistence mode",
    group: "Storage",
  }),
  storageSize: z
    .string()
    .regex(settingPatterns.k8sMemory, "Must be a storage size like 1Gi")
    .default("1Gi")
    .meta({
      title: "Storage Size",
      description: "Persistent volume size when persistence is enabled",
      examples: ["1Gi", "5Gi", "10Gi"],
      group: "Storage",
    }),
});

export const valkeySettings = settings;

export const valkeyHelmSettings = settings.extend({
  version: z.enum(["9.2.2", "8.1", "8.0"]).default("8.1").meta({
    title: "Valkey Version",
    description: "Valkey container image version for the official Helm chart",
    group: "Engine",
  }),
});

export const redisSettings = settings.extend({
  version: z.enum(["7.4", "7.2"]).default("7.4").meta({
    title: "Redis Version",
    description: "Redis container image major.minor version",
    group: "Engine",
  }),
});

export const redisOperatorSettings = z.object({
  version: z.enum(["7.0.15", "7.2.5"]).default("7.2.5").meta({
    title: "Redis Version",
    description: "Opstree Redis Operator image version",
    group: "Engine",
  }),
  clusterSize: z.number().int().min(1).max(5).default(3).meta({
    title: "Replication Nodes",
    description: "Number of Redis replicas managed by the operator",
    group: "High Availability",
  }),
  storageSize: z
    .string()
    .regex(settingPatterns.k8sMemory, "Must be a storage size like 5Gi")
    .default("5Gi")
    .meta({
      title: "Storage Size",
      description: "Persistent volume size per Redis replica",
      examples: ["5Gi", "20Gi"],
      group: "Storage",
    }),
});
