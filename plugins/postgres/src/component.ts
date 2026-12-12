import { defineComponent } from "@moonrake/plugin";
import { z } from "zod";
import { pgClient } from "./pg_client.ts";

export const postgresSettings = z.object({
  version: z.enum(["15", "16", "17"]).default("17").meta({
    title: "PostgreSQL Version",
    description: "PostgreSQL major version",
    widget: "select",
    group: "Engine",
    order: 1,
  }),
  database: z
    .string()
    .min(1)
    .max(63)
    .default("app")
    .meta({
      title: "Database Name",
      description: "Default database created on initialization",
      examples: ["app"],
      readOnly: true,
      widget: "text",
      group: "Database",
      immutable: true,
      order: 2,
    }),
  username: z
    .string()
    .min(1)
    .max(63)
    .default("postgres")
    .meta({
      title: "Username",
      description: "Primary PostgreSQL superuser role",
      examples: ["postgres"],
      readOnly: true,
      widget: "text",
      group: "Database",
      immutable: true,
      order: 3,
    }),
  storageSize: z
    .string()
    .default("10Gi")
    .meta({
      title: "Storage Size",
      description: "Persistent volume size (e.g. 10Gi, 50Gi)",
      examples: ["10Gi", "50Gi"],
      widget: "text",
      group: "Storage & Resources",
      placeholder: "10Gi",
      order: 4,
    }),
  cpu: z
    .string()
    .default("500m")
    .meta({
      title: "CPU",
      description: "CPU allocation for the PostgreSQL container",
      examples: ["500m", "1000m"],
      widget: "text",
      group: "Storage & Resources",
      placeholder: "500m",
      order: 5,
    }),
  memory: z
    .string()
    .default("512Mi")
    .meta({
      title: "Memory",
      description: "Memory allocation for the PostgreSQL container",
      examples: ["512Mi", "2Gi"],
      widget: "text",
      group: "Storage & Resources",
      placeholder: "512Mi",
      order: 6,
    }),
  maxConnections: z.number().int().min(10).max(5000).default(100).meta({
    title: "Max Connections",
    description: "Maximum concurrent client connections",
    widget: "number",
    group: "Tuning",
    order: 7,
  }),
  sharedBuffers: z
    .string()
    .default("256MB")
    .meta({
      title: "Shared Buffers",
      description: "Memory allocated to PostgreSQL shared buffers",
      examples: ["256MB", "1GB"],
      widget: "text",
      group: "Tuning",
      placeholder: "256MB",
      order: 8,
    }),
});

export const postgres = defineComponent({
  displayName: "PostgreSQL",
  icon: "database",
  description: "Managed PostgreSQL relational database",
  chart: "charts/postgres",
  settings: postgresSettings,
  outputs: {
    PGHOST: {
      description: "Cluster DNS hostname for PostgreSQL",
      source: "service:{{.instance}}:host",
    },
    PGPORT: {
      description: "TCP port for PostgreSQL",
      source: "service:{{.instance}}:port:postgres",
    },
    PGDATABASE: {
      description: "Default database name",
      source: "secret:{{.instance}}-credentials:database",
    },
    PGUSER: {
      description: "PostgreSQL username",
      source: "secret:{{.instance}}-credentials:username",
    },
    PGPASSWORD: {
      description: "PostgreSQL password",
      sensitive: true,
      source: "secret:{{.instance}}-credentials:password",
    },
    DATABASE_URL: {
      description: "PostgreSQL connection URI",
      sensitive: true,
      source:
        "template:postgresql://{{.outputs.PGUSER}}:{{.outputs.PGPASSWORD}}@{{.outputs.PGHOST}}:{{.outputs.PGPORT}}/{{.outputs.PGDATABASE}}",
    },
  },
  use: async ({ ctx, next }) => {
    const connection = pgClient.resolveConnectionConfig(ctx);
    return next({ connection });
  },
});
