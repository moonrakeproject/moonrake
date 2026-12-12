import { z } from "zod";
import { keycloak } from "../../../components/keycloak/index.ts";

export const create = keycloak.mutation
  .role("editor")
  .displayName("Create Client")
  .description("Create an OIDC client in a Keycloak realm")
  .input(
    z.object({
      realm: z.string().min(1),
      clientId: z.string().min(1),
      name: z.string().optional(),
      publicClient: z.boolean().default(false),
      serviceAccountsEnabled: z.boolean().default(false),
      redirectUris: z.array(z.string()).default([]),
      enabled: z.boolean().default(true),
    }),
  )
  .output(
    z.object({
      id: z.string(),
      clientId: z.string(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    const created = await ctx.kc.clients.create({
      realm: input.realm,
      clientId: input.clientId,
      ...(input.name ? { name: input.name } : {}),
      enabled: input.enabled,
      protocol: "openid-connect",
      publicClient: input.publicClient,
      standardFlowEnabled: true,
      serviceAccountsEnabled:
        !input.publicClient && input.serviceAccountsEnabled,
      redirectUris: [...input.redirectUris],
    });
    return { id: created.id, clientId: input.clientId };
  });
