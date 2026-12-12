import { z } from "zod";
import { app } from "../../../components/app/index.ts";

export const scale = app.mutation
  .role("deployer")
  .displayName("Scale")
  .description("Scale desired replicas for the app")
  .input(
    z.object({
      replicas: z.number().int().min(0).max(100),
    }),
  )
  .output(
    z.object({
      replicas: z.number().int(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    await ctx.platform.component.updateSettings({ replicas: input.replicas });
    return {
      replicas: input.replicas,
    };
  });
