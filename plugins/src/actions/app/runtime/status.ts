import type { PlatformComponentStatus } from "@moonrake/plugin";
import { z } from "zod";
import { app } from "../../../components/app/index.ts";

function resolvePhase(status: PlatformComponentStatus): string {
  if (status.desiredReplicas === 0) {
    return "scaled-to-zero";
  }
  if (
    status.readyReplicas >= status.desiredReplicas &&
    status.updatedReplicas >= status.desiredReplicas &&
    status.availableReplicas >= status.desiredReplicas
  ) {
    return "running";
  }
  if (status.pods.some((pod) => pod.phase === "Failed")) {
    return "failed";
  }
  return "deploying";
}

export const status = app.query
  .role("viewer")
  .displayName("Get Status")
  .description("Read workload rollout state and replica health for the app")
  .output(
    z.object({
      phase: z.string(),
      image: z.string(),
      revision: z.number().int(),
      desiredReplicas: z.number().int(),
      readyReplicas: z.number().int(),
      availableReplicas: z.number().int(),
      updatedReplicas: z.number().int(),
      pods: z.array(
        z.object({
          name: z.string(),
          phase: z.string(),
          ready: z.boolean(),
          restarts: z.number().int(),
          image: z.string(),
          startedAt: z.string().optional(),
        }),
      ),
    }),
  )
  .handler(async ({ ctx }) => {
    const current = await ctx.platform.component.status();
    return {
      phase: resolvePhase(current),
      image: current.image,
      revision: current.revision,
      desiredReplicas: current.desiredReplicas,
      readyReplicas: current.readyReplicas,
      availableReplicas: current.availableReplicas,
      updatedReplicas: current.updatedReplicas,
      pods: current.pods.map((pod) => ({
        name: pod.name,
        phase: pod.phase.length > 0 ? pod.phase : "Unknown",
        ready: pod.ready,
        restarts: pod.restarts,
        image: pod.image,
        ...(pod.startedAt !== undefined ? { startedAt: pod.startedAt } : {}),
      })),
    };
  });
