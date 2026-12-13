import { z } from "zod";
import { settingPatterns } from "../validation.ts";

export const settings = z.object({
  databaseUrl: z
    .string()
    .regex(settingPatterns.singleLine, "Must be a single-line connection URL")
    .default("")
    .meta({
      title: "Database URL",
      description:
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Moonrake varRef syntax
        "PostgreSQL connection URL (wire a sibling database via ${{ database.DATABASE_URL }})",
      writeOnly: true,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Moonrake varRef syntax
      examples: ["${{ database.DATABASE_URL }}"],
      varRef: true,
      scope: "environment",
      group: "Database",
    }),
  version: z.enum(["26.0", "26.1"]).default("26.1").meta({
    title: "Version",
    description: "Keycloak server image version",
    scope: "project",
    group: "Engine",
  }),
  adminUser: z
    .string()
    .min(1)
    .max(63)
    .regex(
      settingPatterns.username,
      "Must start with an alphanumeric character and contain only letters, digits, dots, underscores, or hyphens",
    )
    .default("admin")
    .meta({
      title: "Admin User",
      description: "Bootstrap administrator username",
      readOnly: true,
      scope: "component",
      group: "Authentication",
    }),
  hostname: z
    .string()
    .max(253)
    .regex(
      settingPatterns.optionalHostname,
      "Must be a valid DNS hostname like auth.example.com",
    )
    .default("")
    .meta({
      title: "Hostname",
      description: "Public hostname for Keycloak (optional)",
      examples: ["auth.example.com"],
      scope: "environment",
      group: "Networking",
    }),
  proxyHeaders: z.enum(["xforwarded", "forwarded"]).default("xforwarded").meta({
    title: "Proxy Headers",
    description: "Reverse proxy header mode",
    scope: "environment",
    group: "Networking",
  }),
  replicas: z.number().int().min(1).max(10).default(1).meta({
    title: "Replicas",
    description: "Number of Keycloak replicas",
    scope: "environment",
    group: "Scaling",
  }),
  cpu: z
    .string()
    .min(1)
    .regex(settingPatterns.k8sCpu, "Must be a CPU quantity like 500m or 2")
    .default("500m")
    .meta({
      title: "CPU",
      description: "CPU request and limit (e.g. 500m, 2)",
      examples: ["500m", "2"],
      scope: "environment",
      group: "Resources",
    }),
  memory: z
    .string()
    .min(1)
    .regex(settingPatterns.k8sMemory, "Must be a memory quantity like 1Gi")
    .default("1Gi")
    .meta({
      title: "Memory",
      description: "Memory request and limit (e.g. 1Gi, 2Gi)",
      examples: ["1Gi", "2Gi"],
      scope: "environment",
      group: "Resources",
    }),
});

export const keycloakOperatorSettings = settings.extend({
  replicas: z.number().int().min(1).max(10).default(2).meta({
    title: "Instances",
    description: "Number of HA Keycloak instances managed by the operator",
    scope: "environment",
    group: "Scaling",
  }),
});
