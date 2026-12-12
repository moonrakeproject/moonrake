import { z } from "zod";
import { keycloak } from "../../component.ts";
import { keycloakClient } from "../../keycloak_client.ts";

export const createClient = keycloak.mutation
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
      client: ctx.client,
      realm: input.realm,
      clientId: input.clientId,
      name: input.name,
      publicClient: input.publicClient,
      serviceAccountsEnabled: input.serviceAccountsEnabled,
      redirectUris: input.redirectUris,
      enabled: input.enabled,
    }),
  );
