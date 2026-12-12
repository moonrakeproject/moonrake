import { z } from "zod";
import { keycloak } from "../../component.ts";
import { keycloakClient } from "../../keycloak_client.ts";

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

export const listClients = keycloak.query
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
      client: ctx.client,
      realm: input.realm,
      clientId: input.clientId,
    });
    return {
      realm: input.realm,
      clients: clients.map((c) => ({
        ...c,
        redirectUris: [...c.redirectUris],
      })),
    };
  });
