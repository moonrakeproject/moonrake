import { z } from "zod";
import { keycloak } from "../../../components/keycloak/index.ts";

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

export const list = keycloak.query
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
    const search = input.search?.trim();
    const raw = await ctx.kc.users.find({
      realm: input.realm,
      ...(search ? { search } : {}),
      max: input.max,
    });
    return {
      realm: input.realm,
      users: raw
        .filter((u) => Boolean(u.id || u.username))
        .map((u) => ({
          id: u.id ?? "",
          username: u.username ?? "",
          email: u.email ?? "",
          firstName: u.firstName ?? "",
          lastName: u.lastName ?? "",
          enabled: u.enabled ?? true,
          emailVerified: u.emailVerified ?? false,
          createdTimestamp:
            typeof u.createdTimestamp === "number" &&
            Number.isFinite(u.createdTimestamp)
              ? u.createdTimestamp
              : undefined,
        })),
    };
  });
