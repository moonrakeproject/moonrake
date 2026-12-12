import { defineComponent } from "@moonrake/plugin";
import { z } from "zod";
import { keycloakClient } from "./keycloak_client.ts";

export const keycloakSettings = z.object({
  databaseUrl: z
    .string()
    .default("")
    .meta({
      title: "Database URL",
      description:
        "PostgreSQL connection URL (wire a sibling database via ${{ postgres.DATABASE_URL }})",
      format: "password",
      writeOnly: true,
      examples: ["${{ postgres.DATABASE_URL }}"],
      placeholder: "${{ postgres.DATABASE_URL }}",
      widget: "text",
      varRef: true,
      secret: true,
      scope: "environment",
      group: "Database",
    }),
  version: z.enum(["25.0", "26.0", "26.1"]).default("26.1").meta({
    title: "Version",
    description: "Keycloak server image version",
    widget: "select",
    scope: "project",
    group: "Engine",
  }),
  adminUser: z.string().min(1).max(63).default("admin").meta({
    title: "Admin User",
    description: "Bootstrap administrator username",
    readOnly: true,
    immutable: true,
    widget: "text",
    scope: "component",
    group: "Authentication",
  }),
  hostname: z
    .string()
    .default("")
    .meta({
      title: "Hostname",
      description: "Public hostname for Keycloak (optional)",
      examples: ["auth.example.com"],
      placeholder: "auth.example.com",
      widget: "text",
      scope: "environment",
      group: "Networking",
    }),
  proxyHeaders: z.enum(["xforwarded", "forwarded"]).default("xforwarded").meta({
    title: "Proxy Headers",
    description: "Reverse proxy header mode",
    widget: "select",
    scope: "environment",
    group: "Networking",
  }),
  replicas: z.number().int().min(1).max(10).default(1).meta({
    title: "Replicas",
    description: "Number of Keycloak replicas",
    widget: "number",
    scope: "environment",
    group: "Scaling",
  }),
  cpu: z
    .string()
    .min(1)
    .default("500m")
    .meta({
      title: "CPU",
      description: "CPU request and limit (e.g. 500m, 2)",
      examples: ["500m", "2"],
      placeholder: "500m",
      widget: "text",
      scope: "environment",
      group: "Resources",
    }),
  memory: z
    .string()
    .min(1)
    .default("1Gi")
    .meta({
      title: "Memory",
      description: "Memory request and limit (e.g. 1Gi, 2Gi)",
      examples: ["1Gi", "2Gi"],
      placeholder: "1Gi",
      widget: "text",
      scope: "environment",
      group: "Resources",
    }),
});

export const keycloak = defineComponent({
  displayName: "Keycloak",
  icon: "shield",
  description:
    "Open-source identity and access management (OIDC, OAuth 2.0, SAML)",
  chart: "charts/keycloak",
  settings: keycloakSettings,
  outputs: {
    KEYCLOAK_URL: {
      description: "Public or cluster URL for Keycloak",
      source: "secret:{{.instance}}-admin:public-url",
    },
    KEYCLOAK_INTERNAL_URL: {
      description: "Cluster-internal HTTP URL for Keycloak",
      source: "template:http://{{.instance}}.{{.namespace}}.svc:8080",
    },
    KEYCLOAK_ADMIN_USER: {
      description: "Keycloak bootstrap administrator username",
      source: "secret:{{.instance}}-admin:username",
    },
    KEYCLOAK_ADMIN_PASSWORD: {
      description: "Keycloak bootstrap administrator password",
      sensitive: true,
      source: "secret:{{.instance}}-admin:password",
    },
  },
  use: async ({ ctx, next }) => {
    const connection = keycloakClient.resolveConnection({
      outputs: ctx.outputs,
      settings: ctx.settings,
    });
    return next({ connection });
  },
});
