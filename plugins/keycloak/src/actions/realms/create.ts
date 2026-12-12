import { z } from "zod";
import { keycloak } from "../../component.ts";
import { keycloakClient } from "../../keycloak_client.ts";

export const createRealm = keycloak.mutation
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
      client: ctx.client,
      realm: input.realm,
      displayName: input.displayName,
      enabled: input.enabled,
    }),
  );
