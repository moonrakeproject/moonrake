import { z } from "zod";
import { keycloak } from "../../component.ts";
import { keycloakClient } from "../../keycloak_client.ts";

export const deleteUser = keycloak.mutation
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
      client: ctx.client,
      realm: input.realm,
      userId: input.userId,
    }),
  );
