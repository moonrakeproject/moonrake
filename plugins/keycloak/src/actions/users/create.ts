import { z } from "zod";
import { keycloak } from "../../component.ts";
import { keycloakClient } from "../../keycloak_client.ts";

export const createUser = keycloak.mutation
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
      client: ctx.client,
      realm: input.realm,
      username: input.username,
      email: input.email,
      firstName: input.firstName,
      lastName: input.lastName,
      password: input.password,
      temporaryPassword: input.temporaryPassword,
      enabled: input.enabled,
      emailVerified: input.emailVerified,
    }),
  );
