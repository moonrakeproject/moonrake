import { z } from "zod";
import { settingPatterns } from "../validation.ts";

export const settings = z.object({
  version: z.enum(["15", "16", "17"]).default("17").meta({
    title: "PostgreSQL Version",
    description: "PostgreSQL major version",
    group: "Engine",
  }),
  database: z
    .string()
    .min(1)
    .max(63)
    .regex(
      settingPatterns.sqlIdentifier,
      "Must be a valid PostgreSQL identifier (letters, digits, underscores)",
    )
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
    .regex(
      settingPatterns.sqlIdentifier,
      "Must be a valid PostgreSQL identifier (letters, digits, underscores)",
    )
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
    .regex(settingPatterns.k8sMemory, "Must be a storage size like 10Gi")
    .default("10Gi")
    .meta({
      title: "Storage Size",
      description: "Persistent volume size (e.g. 10Gi, 50Gi)",
      examples: ["10Gi", "50Gi"],
      group: "Storage & Resources",
    }),
  cpu: z
    .string()
    .regex(settingPatterns.k8sCpu, "Must be a CPU quantity like 500m or 1")
    .default("500m")
    .meta({
      title: "CPU",
      description: "CPU allocation for the PostgreSQL container",
      examples: ["500m", "1000m"],
      group: "Storage & Resources",
    }),
  memory: z
    .string()
    .regex(settingPatterns.k8sMemory, "Must be a memory quantity like 512Mi")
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
    .regex(
      settingPatterns.pgMemory,
      "Must be a PostgreSQL memory size like 256MB or 1GB",
    )
    .default("256MB")
    .meta({
      title: "Shared Buffers",
      description: "Memory allocated to PostgreSQL shared buffers",
      examples: ["256MB", "1GB"],
      group: "Tuning",
    }),
});

export const postgresSettings = settings;

export const cnpgSettings = settings.extend({
  version: z.enum(["16", "17"]).default("17").meta({
    title: "PostgreSQL Version",
    description: "CloudNativePG PostgreSQL major version",
    group: "Engine",
  }),
  instances: z.number().int().min(1).max(5).default(3).meta({
    title: "Instances",
    description: "Number of HA replicas in the CloudNativePG cluster",
    group: "High Availability",
  }),
});
