import { z } from "zod";
import { settingPatterns } from "../validation.ts";

export const settings = z.object({
  version: z.enum(["24.8", "24.12", "25.1", "25.3"]).default("25.3").meta({
    title: "Version",
    description: "ClickHouse server image version",
    scope: "project",
    group: "Engine",
  }),
  database: z
    .string()
    .min(1)
    .max(63)
    .regex(
      settingPatterns.sqlIdentifier,
      "Must be a valid ClickHouse identifier (letters, digits, underscores)",
    )
    .default("default")
    .meta({
      title: "Database",
      description: "Default database name created at startup",
      readOnly: true,
      scope: "component",
      group: "Database",
    }),
  username: z
    .string()
    .min(1)
    .max(63)
    .regex(
      settingPatterns.sqlIdentifier,
      "Must be a valid ClickHouse identifier (letters, digits, underscores)",
    )
    .default("default")
    .meta({
      title: "Username",
      description: "ClickHouse user name",
      readOnly: true,
      scope: "component",
      group: "Database",
    }),
  storageSize: z
    .string()
    .min(1)
    .regex(settingPatterns.k8sMemory, "Must be a storage size like 20Gi")
    .default("20Gi")
    .meta({
      title: "Storage Size",
      description: "Persistent volume size for table data",
      examples: ["20Gi"],
      scope: "environment",
      group: "Storage",
    }),
  maxMemoryUsageGb: z.number().int().min(1).max(512).default(4).meta({
    title: "Max Memory Usage",
    description: "Maximum memory usage per query in GiB",
    scope: "environment",
    group: "Resources",
    unit: "GiB",
  }),
  cpu: z
    .string()
    .min(1)
    .regex(settingPatterns.k8sCpu, "Must be a CPU quantity like 1000m or 2")
    .default("1000m")
    .meta({
      title: "CPU",
      description: "CPU request and limit (e.g. 1000m, 2)",
      examples: ["1000m", "2"],
      scope: "environment",
      group: "Resources",
    }),
  memory: z
    .string()
    .min(1)
    .regex(settingPatterns.k8sMemory, "Must be a memory quantity like 2Gi")
    .default("2Gi")
    .meta({
      title: "Memory",
      description: "Memory request and limit (e.g. 2Gi, 8Gi)",
      examples: ["2Gi", "8Gi"],
      scope: "environment",
      group: "Resources",
    }),
});

export const altinitySettings = settings.extend({
  shardsCount: z.number().int().min(1).max(8).default(1).meta({
    title: "Shards",
    description: "Number of ClickHouse shards in the cluster",
    scope: "environment",
    group: "Clustering",
  }),
  replicasCount: z.number().int().min(1).max(5).default(2).meta({
    title: "Replicas per Shard",
    description: "Number of ClickHouse replicas per shard",
    scope: "environment",
    group: "Clustering",
  }),
});

export const clickhouseOperatorSettings = altinitySettings.extend({
  keeperReplicas: z.enum(["1", "3", "5"]).default("3").meta({
    title: "Keeper Replicas",
    description:
      "Number of ClickHouse Keeper ensemble nodes for cluster coordination",
    scope: "environment",
    group: "Clustering",
  }),
});
