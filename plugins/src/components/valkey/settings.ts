import { z } from "zod";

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
    .default("1Gi")
    .meta({
      title: "Storage Size",
      description: "Persistent volume size when persistence is enabled",
      examples: ["1Gi", "5Gi", "10Gi"],
      group: "Storage",
    }),
});

export const valkeySettings = settings;
