import { z } from "zod";
import { keycloak } from "../../../components/keycloak/index.ts";

export const del = keycloak.mutation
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
  .handler(async ({ ctx, input }) => {
    await ctx.kc.clients.del({ realm: input.realm, id: input.id });
    return { deleted: true, id: input.id };
  });
