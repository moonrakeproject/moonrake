import { z } from "zod";
import { app } from "../../component.ts";
import { type K8sDeployment, k8s } from "../../k8s.ts";

function resolvePhase(dep: K8sDeployment): string {
  if (dep.desiredReplicas === 0) {
    return "scaled-to-zero";
  }
  const availableCond = dep.conditions.find((c) => c.type === "Available");
  const progressingCond = dep.conditions.find((c) => c.type === "Progressing");
  if (progressingCond?.reason === "ProgressDeadlineExceeded") {
    return "failed";
  }
  if (
    dep.readyReplicas >= dep.desiredReplicas &&
    dep.updatedReplicas >= dep.desiredReplicas &&
    (availableCond === undefined || availableCond.status === "True")
  ) {
    return "running";
  }
  return "deploying";
}

export const getStatus = app.query
  .role("viewer")
  .displayName("Get Status")
  .description("Read Deployment rollout state and pod health for the app")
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
    const dep = await ctx.k8s.getDeployment({
      namespace: ctx.namespace,
      name: ctx.component,
      signal: ctx.signal,
    });
    const selector =
      Object.keys(dep.matchLabels).length > 0
        ? k8s.toLabelSelector(dep.matchLabels)
        : `app.kubernetes.io/instance=${ctx.component}`;
    const pods = await ctx.k8s.listPods({
      namespace: ctx.namespace,
      labelSelector: selector,
      signal: ctx.signal,
    });
    return {
      phase: resolvePhase(dep),
      image: dep.image,
      revision: dep.revision,
      desiredReplicas: dep.desiredReplicas,
      readyReplicas: dep.readyReplicas,
      availableReplicas: dep.availableReplicas,
      updatedReplicas: dep.updatedReplicas,
      pods: [...pods],
    };
  });
