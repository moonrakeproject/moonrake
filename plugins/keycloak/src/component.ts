import KcAdminClient from "@keycloak/keycloak-admin-client";
import { defineComponent, PluginError } from "@moonrake/plugin";
import { z } from "zod";

export const keycloakSettings = z.object({
  databaseUrl: z
    .string()
    .default("")
    .meta({
      title: "Database URL",
      description:
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Moonrake varRef syntax
        "PostgreSQL connection URL (wire a sibling database via ${{ postgres.DATABASE_URL }})",
      writeOnly: true,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Moonrake varRef syntax
      examples: ["${{ postgres.DATABASE_URL }}"],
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
  adminUser: z.string().min(1).max(63).default("admin").meta({
    title: "Admin User",
    description: "Bootstrap administrator username",
    readOnly: true,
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
    .default("1Gi")
    .meta({
      title: "Memory",
      description: "Memory request and limit (e.g. 1Gi, 2Gi)",
      examples: ["1Gi", "2Gi"],
      scope: "environment",
      group: "Resources",
    }),
});

export const keycloak = defineComponent({
  displayName: "Keycloak",
  icon: "shield",
  description:
    "Open-source identity and access management (OIDC, OAuth 2.0, SAML)",
  workload: {
    kind: "stateless",
    image: "quay.io/keycloak/keycloak:{{ .settings.version }}",
    replicas: "{{ .settings.replicas }}",
    ports: [{ name: "http", port: 8080 }],
    secrets: {
      adminPassword: { generate: "alphanumeric", length: 32 },
    },
    args: [
      { when: 'databaseUrl != ""', value: ["start", "--optimized"] },
      { when: 'databaseUrl == ""', value: ["start-dev"] },
    ],
    env: {
      KC_BOOTSTRAP_ADMIN_USERNAME: "{{ .settings.adminUser }}",
      KC_BOOTSTRAP_ADMIN_PASSWORD: "{{ .secrets.adminPassword }}",
      KC_PROXY_HEADERS: "{{ .settings.proxyHeaders }}",
      KC_HEALTH_ENABLED: "true",
      KC_HTTP_ENABLED: "true",
      KC_HOSTNAME: {
        when: 'hostname != ""',
        value: "{{ .settings.hostname }}",
      },
      KC_DB: {
        when: 'databaseUrl != ""',
        value: "postgres",
      },
      KC_DB_URL: {
        when: 'databaseUrl != ""',
        value: "{{ pgToJdbc .settings.databaseUrl }}",
      },
      KC_DB_USERNAME: {
        when: 'databaseUrl != ""',
        value: "{{ pgUser .settings.databaseUrl }}",
      },
      KC_DB_PASSWORD: {
        when: 'databaseUrl != ""',
        value: "{{ pgPassword .settings.databaseUrl }}",
      },
    },
    resources: {
      cpu: "{{ .settings.cpu }}",
      memory: "{{ .settings.memory }}",
    },
    route: {
      when: 'hostname != ""',
      host: "{{ .settings.hostname }}",
      port: "http",
    },
    probes: {
      readiness: {
        httpGet: { path: "/realms/master", port: "http" },
        initialDelaySeconds: 15,
      },
    },
  },
  settings: keycloakSettings,
  outputs: {
    KEYCLOAK_INTERNAL_URL: {
      value: "http://{{ .service.host }}:{{ .service.port.http }}",
      description: "Cluster-internal HTTP URL for Keycloak",
    },
    KEYCLOAK_URL: {
      value: "{{ default .outputs.KEYCLOAK_INTERNAL_URL .route.url }}",
      description: "Public or cluster URL for Keycloak",
    },
    KEYCLOAK_ADMIN_USER: {
      value: "{{ .settings.adminUser }}",
      description: "Keycloak bootstrap administrator username",
    },
    KEYCLOAK_ADMIN_PASSWORD: {
      value: "{{ .secrets.adminPassword }}",
      description: "Keycloak bootstrap administrator password",
      sensitive: true,
    },
  },
  use: async ({ ctx, next }) => {
    const kc = new KcAdminClient({
      baseUrl: ctx.requireOutput("KEYCLOAK_INTERNAL_URL").replace(/\/+$/, ""),
      realmName: "master",
    });
    try {
      await kc.auth({
        grantType: "password",
        clientId: "admin-cli",
        username: ctx.requireOutput("KEYCLOAK_ADMIN_USER"),
        password: ctx.requireOutput("KEYCLOAK_ADMIN_PASSWORD"),
      });
      return await next({ kc });
    } catch (err) {
      throw PluginError.fromError(err);
    }
  },
});
