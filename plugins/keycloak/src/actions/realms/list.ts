import { z } from "zod";
import { keycloak } from "../../component.ts";
import { keycloakClient } from "../../keycloak_client.ts";

const realmSchema = z.object({
  id: z.string(),
  realm: z.string(),
  displayName: z.string(),
  enabled: z.boolean(),
  registrationAllowed: z.boolean(),
  loginWithEmailAllowed: z.boolean(),
});

export const listRealms = keycloak.query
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
      client: ctx.client,
    });
    return { realms: [...realms] };
  });
