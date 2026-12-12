import { z } from "zod";
import { app } from "../../component.ts";
import { k8s } from "../../k8s.ts";

export const listDeployments = app.query
  .role("viewer")
  .displayName("List Deployments")
  .description("List ReplicaSet rollout revisions for the app")
  .output(
    z.object({
      currentRevision: z.number().int(),
      revisions: z.array(
        z.object({
          revision: z.number().int(),
          name: z.string(),
          image: z.string(),
          desiredReplicas: z.number().int(),
          readyReplicas: z.number().int(),
          createdAt: z.string(),
          active: z.boolean(),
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
    const replicaSets = await ctx.k8s.listReplicaSets({
      namespace: ctx.namespace,
      labelSelector: selector,
      signal: ctx.signal,
    });
    return {
      currentRevision: dep.revision,
      revisions: replicaSets.map((rs) => ({
        revision: rs.revision,
        name: rs.name,
        image: rs.image,
        desiredReplicas: rs.desiredReplicas,
        readyReplicas: rs.readyReplicas,
        createdAt: rs.createdAt,
        active: rs.revision === dep.revision && rs.revision > 0,
      })),
    };
  });
