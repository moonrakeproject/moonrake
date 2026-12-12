import { z } from "zod";
import { app } from "../../../components/app/index.ts";

export const list = app.query
  .role("viewer")
  .displayName("List Deployments")
  .description("List rollout revisions for the app")
  .output(
    z.object({
      currentRevision: z.number().int(),
      revisions: z.array(
        z.object({
          revision: z.number().int(),
          image: z.string(),
          createdAt: z.string(),
          active: z.boolean(),
        }),
      ),
    }),
  )
  .handler(async ({ ctx }) => {
    const [currentStatus, history] = await Promise.all([
      ctx.platform.component.status(),
      ctx.platform.component.revisions(),
    ]);

    const sorted = [...history].sort((a, b) => b.revision - a.revision);
    const currentRevision =
      currentStatus.revision > 0
        ? currentStatus.revision
        : (sorted[0]?.revision ?? 0);

    const revisions = sorted.map((rev) => ({
      revision: rev.revision,
      image: rev.image,
      createdAt: rev.createdAt,
      active: rev.revision === currentRevision && rev.revision > 0,
    }));

    return { currentRevision, revisions };
  });
