import { z } from "zod";
import { keycloak } from "../../../components/keycloak/index.ts";

const clientSchema = z.object({
  id: z.string(),
  clientId: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  protocol: z.string(),
  publicClient: z.boolean(),
  serviceAccountsEnabled: z.boolean(),
  redirectUris: z.array(z.string()),
});

export const list = keycloak.query
  .role("viewer")
  .displayName("List Clients")
  .description("List OIDC/OAuth clients in a Keycloak realm")
  .input(
    z.object({
      realm: z.string().min(1),
      clientId: z.string().optional(),
    }),
  )
  .output(
    z.object({
      realm: z.string(),
      clients: z.array(clientSchema),
    }),
  )
  .handler(async ({ ctx, input }) => {
    const clientId = input.clientId?.trim();
    const raw = await ctx.kc.clients.find({
      realm: input.realm,
      ...(clientId ? { clientId } : {}),
    });
    return {
      realm: input.realm,
      clients: raw
        .filter((c) => Boolean(c.id || c.clientId))
        .map((c) => ({
          id: c.id ?? "",
          clientId: c.clientId ?? "",
          name: c.name ?? "",
          enabled: c.enabled ?? true,
          protocol: c.protocol ?? "openid-connect",
          publicClient: c.publicClient ?? false,
          serviceAccountsEnabled: c.serviceAccountsEnabled ?? false,
          redirectUris: Array.isArray(c.redirectUris)
            ? c.redirectUris.filter((u): u is string => typeof u === "string")
            : [],
        })),
    };
  });
