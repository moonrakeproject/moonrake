import { definePlugin } from "@moonrake/plugin";
import { z } from "zod";
import { keycloak } from "./component.ts";
import { keycloakClient } from "./keycloak_client.ts";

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

export const plugin = definePlugin({
  name: "keycloak",
  displayName: "Keycloak",
  description:
    "Managed Keycloak identity and access management with realm, user, and client administration",
  version: "0.1.0",
  icon: "shield",
  repository: "https://github.com/moonrakeproject/plugin-keycloak",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-keycloak:0.1.0",
    port: 8080,
  },
  components: {
    keycloak,
  },
  actions: {
    listRealms: keycloak.query
      .role("viewer")
      .displayName("List Realms")
      .description("List all Keycloak realms")
      .output(
        z.object({
          realms: z.array(realmSchema),
        }),
      )
      .handler(async ({ ctx }) => {
        const realms = await keycloakClient.listRealms({
          connection: ctx.connection,
          signal: ctx.signal,
        });
        return { realms: [...realms] };
      }),

    createRealm: keycloak.mutation
      .role("editor")
      .displayName("Create Realm")
      .description("Create a new Keycloak realm")
      .input(
        z.object({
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
      )
      .output(
        z.object({
          realm: z.string(),
          enabled: z.boolean(),
        }),
      )
      .handler(async ({ ctx, input }) =>
        keycloakClient.createRealm({
          connection: ctx.connection,
          realm: input.realm,
          displayName: input.displayName,
          enabled: input.enabled,
          signal: ctx.signal,
        }),
      ),

    listUsers: keycloak.query
      .role("viewer")
      .displayName("List Users")
      .description("List users in a Keycloak realm")
      .input(
        z.object({
          realm: z.string().min(1),
          search: z.string().optional(),
          max: z.number().int().min(1).max(500).default(100),
        }),
      )
      .output(
        z.object({
          realm: z.string(),
          users: z.array(userSchema),
        }),
      )
      .handler(async ({ ctx, input }) => {
        const users = await keycloakClient.listUsers({
          connection: ctx.connection,
          realm: input.realm,
          search: input.search,
          max: input.max,
          signal: ctx.signal,
        });
        return { realm: input.realm, users: [...users] };
      }),

    createUser: keycloak.mutation
      .role("editor")
      .displayName("Create User")
      .description("Create a user in a Keycloak realm")
      .input(
        z.object({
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
      )
      .output(
        z.object({
          id: z.string(),
          username: z.string(),
        }),
      )
      .handler(async ({ ctx, input }) =>
        keycloakClient.createUser({
          connection: ctx.connection,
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
        }),
      ),

    deleteUser: keycloak.mutation
      .role("editor")
      .displayName("Delete User")
      .description("Delete a user from a Keycloak realm")
      .input(
        z.object({
          realm: z.string().min(1),
          userId: z.string().min(1),
        }),
      )
      .output(
        z.object({
          deleted: z.boolean(),
          userId: z.string(),
        }),
      )
      .handler(async ({ ctx, input }) =>
        keycloakClient.deleteUser({
          connection: ctx.connection,
          realm: input.realm,
          userId: input.userId,
          signal: ctx.signal,
        }),
      ),

    listClients: keycloak.query
      .role("viewer")
      .displayName("List Clients")
      .description("List OIDC/OAuth clients in a Keycloak realm")
      .input(
        z.object({
          realm: z.string().min(1),
          clientId: z.string().optional(),
        }),
      )
      .output(
        z.object({
          realm: z.string(),
          clients: z.array(clientSchema),
        }),
      )
      .handler(async ({ ctx, input }) => {
        const clients = await keycloakClient.listClients({
          connection: ctx.connection,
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
      }),

    createClient: keycloak.mutation
      .role("editor")
      .displayName("Create Client")
      .description("Create an OIDC client in a Keycloak realm")
      .input(
        z.object({
          realm: z.string().min(1),
          clientId: z.string().min(1),
          name: z.string().optional(),
          publicClient: z.boolean().default(false),
          serviceAccountsEnabled: z.boolean().default(false),
          redirectUris: z.array(z.string()).default([]),
          enabled: z.boolean().default(true),
        }),
      )
      .output(
        z.object({
          id: z.string(),
          clientId: z.string(),
        }),
      )
      .handler(async ({ ctx, input }) =>
        keycloakClient.createClient({
          connection: ctx.connection,
          realm: input.realm,
          clientId: input.clientId,
          name: input.name,
          publicClient: input.publicClient,
          serviceAccountsEnabled: input.serviceAccountsEnabled,
          redirectUris: input.redirectUris,
          enabled: input.enabled,
          signal: ctx.signal,
        }),
      ),

    deleteClient: keycloak.mutation
      .role("editor")
      .displayName("Delete Client")
      .description("Delete a client from a Keycloak realm")
      .input(
        z.object({
          realm: z.string().min(1),
          id: z.string().min(1),
        }),
      )
      .output(
        z.object({
          deleted: z.boolean(),
          id: z.string(),
        }),
      )
      .handler(async ({ ctx, input }) =>
        keycloakClient.deleteClient({
          connection: ctx.connection,
          realm: input.realm,
          id: input.id,
          signal: ctx.signal,
        }),
      ),
  },
  permissions: [],
});

export default plugin;
