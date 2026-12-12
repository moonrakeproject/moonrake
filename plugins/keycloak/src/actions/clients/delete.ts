import { z } from "zod";
import { keycloak } from "../../component.ts";
import { keycloakClient } from "../../keycloak_client.ts";

export const deleteClient = keycloak.mutation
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
      client: ctx.client,
      realm: input.realm,
      id: input.id,
    }),
  );
