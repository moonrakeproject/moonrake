import { z } from "zod";
import { keycloak } from "../../component.ts";
import { keycloakClient } from "../../keycloak_client.ts";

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

export const listUsers = keycloak.query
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
      client: ctx.client,
      realm: input.realm,
      search: input.search,
      max: input.max,
    });
    return { realm: input.realm, users: [...users] };
  });
