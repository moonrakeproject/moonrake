import { PluginError } from "@moonrake/plugin";
import { z } from "zod";
import { app } from "../../../components/app/index.ts";

export const rollback = app.mutation
  .role("deployer")
  .displayName("Rollback")
  .description("Roll back the app to a previous revision")
  .input(
    z.object({
      revision: z.number().int().min(1).optional(),
    }),
  )
  .output(
    z.object({
      targetRevision: z.number().int(),
      image: z.string(),
      revision: z.number().int(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    let targetRevision = input.revision;
    if (targetRevision === undefined) {
      const [currentStatus, history] = await Promise.all([
        ctx.platform.component.status(),
        ctx.platform.component.revisions(),
      ]);
      const previous = [...history]
        .sort((a, b) => b.revision - a.revision)
        .find(
          (rev) => rev.revision > 0 && rev.revision < currentStatus.revision,
        );
      if (previous === undefined) {
        throw new PluginError(
          "NOT_FOUND",
          `No previous revision available to roll back "${ctx.component}"`,
        );
      }
      targetRevision = previous.revision;
    }

    const rolledBack = await ctx.platform.component.rollback(targetRevision);

    return {
      targetRevision,
      image: rolledBack.image,
      revision: rolledBack.revision,
    };
  });
