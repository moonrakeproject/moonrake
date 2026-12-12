import {
  defineAction,
  defineComponentType,
  defineOutput,
  definePanel,
  definePlugin,
  defineSettings,
} from "@moonrake/plugin";
import { z } from "zod";
import { keycloakClient } from "./keycloak_client.ts";

const keycloakSettings = defineSettings(
  z.object({
    databaseUrl: z
      .string()
      .default("")
      .describe(
        "PostgreSQL connection URL (wire a sibling database via ${{ postgres.DATABASE_URL }})",
      ),
    version: z
      .enum(["25.0", "26.0", "26.1"])
      .default("26.1")
      .describe("Keycloak server image version"),
    adminUser: z
      .string()
      .min(1)
      .max(63)
      .default("admin")
      .describe("Bootstrap administrator username"),
    hostname: z
      .string()
      .default("")
      .describe("Public hostname for Keycloak (optional)"),
    proxyHeaders: z
      .enum(["xforwarded", "forwarded"])
      .default("xforwarded")
      .describe("Reverse proxy header mode"),
    replicas: z
      .number()
      .int()
      .min(1)
      .max(10)
      .default(1)
      .describe("Number of Keycloak replicas"),
    cpu: z
      .string()
      .min(1)
      .default("500m")
      .describe("CPU request and limit (e.g. 500m, 2)"),
    memory: z
      .string()
      .min(1)
      .default("1Gi")
      .describe("Memory request and limit (e.g. 1Gi, 2Gi)"),
  }),
  {
    databaseUrl: {
      widget: "text",
      varRef: true,
      secret: true,
      scope: "environment",
      group: "Database",
      order: 1,
      placeholder: "${{ postgres.DATABASE_URL }}",
    },
    version: {
      widget: "select",
      scope: "project",
      group: "Engine",
      order: 2,
    },
    adminUser: {
      widget: "text",
      scope: "component",
      group: "Authentication",
      order: 3,
      immutable: true,
    },
    hostname: {
      widget: "text",
      scope: "environment",
      group: "Networking",
      order: 4,
      placeholder: "auth.example.com",
    },
    proxyHeaders: {
      widget: "select",
      scope: "environment",
      group: "Networking",
      order: 5,
    },
    replicas: {
      widget: "number",
      scope: "environment",
      group: "Scaling",
      order: 6,
    },
    cpu: {
      widget: "text",
      scope: "environment",
      group: "Resources",
      order: 7,
      placeholder: "500m",
    },
    memory: {
      widget: "text",
      scope: "environment",
      group: "Resources",
      order: 8,
      placeholder: "1Gi",
    },
  },
);

const keycloakComponentType = defineComponentType({
  id: "keycloak",
  displayName: "Keycloak",
  description:
    "Open-source identity and access management (OIDC, OAuth 2.0, SAML)",
  icon: "shield",
  schemaVersion: 1,
  settings: keycloakSettings,
  chart: "charts/keycloak",
  outputs: [
    defineOutput({
      name: "KEYCLOAK_URL",
      description: "Public or cluster URL for Keycloak",
      sensitive: false,
      source: "secret:{{.instance}}-admin:public-url",
    }),
    defineOutput({
      name: "KEYCLOAK_INTERNAL_URL",
      description: "Cluster-internal HTTP URL for Keycloak",
      sensitive: false,
      source: "template:http://{{.instance}}.{{.namespace}}.svc:8080",
    }),
    defineOutput({
      name: "KEYCLOAK_ADMIN_USER",
      description: "Keycloak bootstrap administrator username",
      sensitive: false,
      source: "secret:{{.instance}}-admin:username",
    }),
    defineOutput({
      name: "KEYCLOAK_ADMIN_PASSWORD",
      description: "Keycloak bootstrap administrator password",
      sensitive: true,
      source: "secret:{{.instance}}-admin:password",
    }),
  ],
});

const realmSchema = z.object({
  id: z.string(),
  realm: z.string(),
  displayName: z.string(),
  enabled: z.boolean(),
  registrationAllowed: z.boolean(),
  loginWithEmailAllowed: z.boolean(),
});

const userSchema = z.object({
  id: z.string(),
  username: z.string(),
  email: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  enabled: z.boolean(),
  emailVerified: z.boolean(),
  createdTimestamp: z.number().optional(),
});

const clientSchema = z.object({
  id: z.string(),
  clientId: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  protocol: z.string(),
  publicClient: z.boolean(),
  serviceAccountsEnabled: z.boolean(),
  redirectUris: z.array(z.string()),
});

const listRealmsAction = defineAction({
  id: "list-realms",
  displayName: "List Realms",
  description: "List all Keycloak realms",
  componentTypes: ["keycloak"],
  role: "viewer",
  mutating: false,
  input: z.object({}),
  output: z.object({
    realms: z.array(realmSchema),
  }),
  handler: async (ctx) => {
    const connection = keycloakClient.resolveConnection({
      outputs: ctx.outputs,
      settings: ctx.settings,
    });
    const realms = await keycloakClient.listRealms({
      connection,
      signal: ctx.signal,
    });
    return { realms: [...realms] };
  },
});

const createRealmAction = defineAction({
  id: "create-realm",
  displayName: "Create Realm",
  description: "Create a new Keycloak realm",
  componentTypes: ["keycloak"],
  role: "editor",
  mutating: true,
  input: z.object({
    realm: z
      .string()
      .min(1)
      .max(63)
      .regex(
        /^[a-zA-Z0-9_-]+$/,
        "Realm name may contain letters, digits, '-' and '_'",
      ),
    displayName: z.string().optional(),
    enabled: z.boolean().default(true),
  }),
  output: z.object({
    realm: z.string(),
    enabled: z.boolean(),
  }),
  handler: async (ctx, input) => {
    const connection = keycloakClient.resolveConnection({
      outputs: ctx.outputs,
      settings: ctx.settings,
    });
    return keycloakClient.createRealm({
      connection,
      realm: input.realm,
      displayName: input.displayName,
      enabled: input.enabled,
      signal: ctx.signal,
    });
  },
});

const listUsersAction = defineAction({
  id: "list-users",
  displayName: "List Users",
  description: "List users in a Keycloak realm",
  componentTypes: ["keycloak"],
  role: "viewer",
  mutating: false,
  input: z.object({
    realm: z.string().min(1),
    search: z.string().optional(),
    max: z.number().int().min(1).max(500).default(100),
  }),
  output: z.object({
    realm: z.string(),
    users: z.array(userSchema),
  }),
  handler: async (ctx, input) => {
    const connection = keycloakClient.resolveConnection({
      outputs: ctx.outputs,
      settings: ctx.settings,
    });
    const users = await keycloakClient.listUsers({
      connection,
      realm: input.realm,
      search: input.search,
      max: input.max,
      signal: ctx.signal,
    });
    return { realm: input.realm, users: [...users] };
  },
});

const createUserAction = defineAction({
  id: "create-user",
  displayName: "Create User",
  description: "Create a user in a Keycloak realm",
  componentTypes: ["keycloak"],
  role: "editor",
  mutating: true,
  input: z.object({
    realm: z.string().min(1),
    username: z.string().min(1),
    email: z.string().optional(),
    firstName: z.string().optional(),
    lastName: z.string().optional(),
    password: z.string().optional(),
    temporaryPassword: z.boolean().default(false),
    enabled: z.boolean().default(true),
    emailVerified: z.boolean().default(false),
  }),
  output: z.object({
    id: z.string(),
    username: z.string(),
  }),
  handler: async (ctx, input) => {
    const connection = keycloakClient.resolveConnection({
      outputs: ctx.outputs,
      settings: ctx.settings,
    });
    return keycloakClient.createUser({
      connection,
      realm: input.realm,
      username: input.username,
      email: input.email,
      firstName: input.firstName,
      lastName: input.lastName,
      password: input.password,
      temporaryPassword: input.temporaryPassword,
      enabled: input.enabled,
      emailVerified: input.emailVerified,
      signal: ctx.signal,
    });
  },
});

const deleteUserAction = defineAction({
  id: "delete-user",
  displayName: "Delete User",
  description: "Delete a user from a Keycloak realm",
  componentTypes: ["keycloak"],
  role: "editor",
  mutating: true,
  input: z.object({
    realm: z.string().min(1),
    userId: z.string().min(1),
  }),
  output: z.object({
    deleted: z.boolean(),
    userId: z.string(),
  }),
  handler: async (ctx, input) => {
    const connection = keycloakClient.resolveConnection({
      outputs: ctx.outputs,
      settings: ctx.settings,
    });
    return keycloakClient.deleteUser({
      connection,
      realm: input.realm,
      userId: input.userId,
      signal: ctx.signal,
    });
  },
});

const listClientsAction = defineAction({
  id: "list-clients",
  displayName: "List Clients",
  description: "List OIDC/OAuth clients in a Keycloak realm",
  componentTypes: ["keycloak"],
  role: "viewer",
  mutating: false,
  input: z.object({
    realm: z.string().min(1),
    clientId: z.string().optional(),
  }),
  output: z.object({
    realm: z.string(),
    clients: z.array(clientSchema),
  }),
  handler: async (ctx, input) => {
    const connection = keycloakClient.resolveConnection({
      outputs: ctx.outputs,
      settings: ctx.settings,
    });
    const clients = await keycloakClient.listClients({
      connection,
      realm: input.realm,
      clientId: input.clientId,
      signal: ctx.signal,
    });
    return {
      realm: input.realm,
      clients: clients.map((c) => ({
        ...c,
        redirectUris: [...c.redirectUris],
      })),
    };
  },
});

const createClientAction = defineAction({
  id: "create-client",
  displayName: "Create Client",
  description: "Create an OIDC client in a Keycloak realm",
  componentTypes: ["keycloak"],
  role: "editor",
  mutating: true,
  input: z.object({
    realm: z.string().min(1),
    clientId: z.string().min(1),
    name: z.string().optional(),
    publicClient: z.boolean().default(false),
    serviceAccountsEnabled: z.boolean().default(false),
    redirectUris: z.array(z.string()).default([]),
    enabled: z.boolean().default(true),
  }),
  output: z.object({
    id: z.string(),
    clientId: z.string(),
  }),
  handler: async (ctx, input) => {
    const connection = keycloakClient.resolveConnection({
      outputs: ctx.outputs,
      settings: ctx.settings,
    });
    return keycloakClient.createClient({
      connection,
      realm: input.realm,
      clientId: input.clientId,
      name: input.name,
      publicClient: input.publicClient,
      serviceAccountsEnabled: input.serviceAccountsEnabled,
      redirectUris: input.redirectUris,
      enabled: input.enabled,
      signal: ctx.signal,
    });
  },
});

const deleteClientAction = defineAction({
  id: "delete-client",
  displayName: "Delete Client",
  description: "Delete a client from a Keycloak realm",
  componentTypes: ["keycloak"],
  role: "editor",
  mutating: true,
  input: z.object({
    realm: z.string().min(1),
    id: z.string().min(1),
  }),
  output: z.object({
    deleted: z.boolean(),
    id: z.string(),
  }),
  handler: async (ctx, input) => {
    const connection = keycloakClient.resolveConnection({
      outputs: ctx.outputs,
      settings: ctx.settings,
    });
    return keycloakClient.deleteClient({
      connection,
      realm: input.realm,
      id: input.id,
      signal: ctx.signal,
    });
  },
});

const adminPanel = definePanel({
  id: "admin",
  title: "Realms, Users & Clients",
  icon: "users",
  componentTypes: ["keycloak"],
  entrypoint: "src/panels/admin.tsx",
  requiredAction: "list-realms",
});

export const plugin = definePlugin({
  name: "keycloak",
  displayName: "Keycloak",
  description:
    "Managed Keycloak identity and access management with realm, user, and client administration",
  version: "0.1.0",
  icon: "shield",
  repository: "https://github.com/moonrakeproject/plugin-keycloak",
  componentTypes: [keycloakComponentType],
  actions: [
    listRealmsAction,
    createRealmAction,
    listUsersAction,
    createUserAction,
    deleteUserAction,
    listClientsAction,
    createClientAction,
    deleteClientAction,
  ],
  panels: [adminPanel],
  permissions: [],
  backend: {
    chart: "charts/backend",
    port: 8080,
  },
});

export default plugin;
