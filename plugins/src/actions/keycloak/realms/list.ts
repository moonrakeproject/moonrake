import { z } from "zod";
import { keycloak } from "../../../components/keycloak/index.ts";

const realmSchema = z.object({
  id: z.string(),
  realm: z.string(),
  displayName: z.string(),
  enabled: z.boolean(),
  registrationAllowed: z.boolean(),
  loginWithEmailAllowed: z.boolean(),
});

export const list = keycloak.query
  .role("viewer")
  .displayName("List Realms")
  .description("List all Keycloak realms")
  .output(
    z.object({
      realms: z.array(realmSchema),
    }),
  )
  .handler(async ({ ctx }) => {
    const raw = await ctx.kc.realms.find();
    return {
      realms: raw
        .filter((r) => typeof r.realm === "string" && r.realm.length > 0)
        .map((r) => ({
          id: r.id ?? r.realm ?? "",
          realm: r.realm ?? "",
          displayName: r.displayName ?? "",
          enabled: r.enabled ?? true,
          registrationAllowed: r.registrationAllowed ?? false,
          loginWithEmailAllowed: r.loginWithEmailAllowed ?? true,
        })),
    };
  });
