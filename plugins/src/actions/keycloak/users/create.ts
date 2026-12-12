import { z } from "zod";
import { keycloak } from "../../../components/keycloak/index.ts";

export const create = keycloak.mutation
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
  .handler(async ({ ctx, input }) => {
    const created = await ctx.kc.users.create({
      realm: input.realm,
      username: input.username,
      enabled: input.enabled,
      emailVerified: input.emailVerified,
      ...(input.email ? { email: input.email } : {}),
      ...(input.firstName ? { firstName: input.firstName } : {}),
      ...(input.lastName ? { lastName: input.lastName } : {}),
      ...(input.password
        ? {
            credentials: [
              {
                type: "password",
                value: input.password,
                temporary: input.temporaryPassword,
              },
            ],
          }
        : {}),
    });
    return { id: created.id, username: input.username };
  });
