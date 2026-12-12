import KcAdminClient from "@keycloak/keycloak-admin-client";
import { defineComponent, PluginError } from "@moonrake/plugin";
import { settings } from "./settings.ts";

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
      { when: '.databaseUrl != ""', value: ["start", "--optimized"] },
      { when: '.databaseUrl == ""', value: ["start-dev"] },
    ],
    env: {
      KC_BOOTSTRAP_ADMIN_USERNAME: "{{ .settings.adminUser }}",
      KC_BOOTSTRAP_ADMIN_PASSWORD: "{{ .secrets.adminPassword }}",
      KC_PROXY_HEADERS: "{{ .settings.proxyHeaders }}",
      KC_HEALTH_ENABLED: "true",
      KC_HTTP_ENABLED: "true",
      KC_HOSTNAME: {
        when: '.hostname != ""',
        value: "{{ .settings.hostname }}",
      },
      KC_DB: {
        when: '.databaseUrl != ""',
        value: "postgres",
      },
      KC_DB_URL: {
        when: '.databaseUrl != ""',
        value: "{{ pgToJdbc .settings.databaseUrl }}",
      },
      KC_DB_USERNAME: {
        when: '.databaseUrl != ""',
        value: "{{ pgUser .settings.databaseUrl }}",
      },
      KC_DB_PASSWORD: {
        when: '.databaseUrl != ""',
        value: "{{ pgPassword .settings.databaseUrl }}",
      },
    },
    resources: {
      cpu: "{{ .settings.cpu }}",
      memory: "{{ .settings.memory }}",
    },
    route: {
      when: '.hostname != ""',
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
  settings,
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
