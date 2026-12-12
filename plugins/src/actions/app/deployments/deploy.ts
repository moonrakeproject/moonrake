import { z } from "zod";
import { app } from "../../../components/app/index.ts";

export const deploy = app.mutation
  .role("deployer")
  .displayName("Deploy")
  .description("Trigger a new rollout or update the container image/tag")
  .input(
    z.object({
      image: z.string().min(1).optional(),
      tag: z.string().min(1).optional(),
      restart: z.boolean().default(true),
    }),
  )
  .output(
    z.object({
      image: z.string(),
      revision: z.number().int(),
      restartedAt: z.string(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    await ctx.platform.component.updateSettings({
      ...(input.image ? { image: input.image } : {}),
      ...(input.tag ? { tag: input.tag } : {}),
    });

    const current = await ctx.platform.component.status();

    return {
      image: current.image,
      revision: current.revision,
      restartedAt: new Date().toISOString(),
    };
  });
