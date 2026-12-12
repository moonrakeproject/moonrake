import { z } from "zod";
import { keycloak } from "../../../components/keycloak/index.ts";

export const del = keycloak.mutation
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
  .handler(async ({ ctx, input }) => {
    await ctx.kc.users.del({ realm: input.realm, id: input.userId });
    return { deleted: true, userId: input.userId };
  });
