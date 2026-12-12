import { z } from "zod";
import { app } from "../../component.ts";
import { k8s } from "../../k8s.ts";

function formatTimestamp(value: Date | string | undefined): string {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  }
  return typeof value === "string" ? value : "";
}

export const list = app.query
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
    const reqOpts = k8s.withAbortSignal(ctx.signal);
    const dep = await ctx.k8s.apps.readNamespacedDeployment(
      { name: ctx.component, namespace: ctx.namespace },
      reqOpts,
    );
    const currentRevision = k8s.parseRevision(dep.metadata?.annotations);
    const rsList = await ctx.k8s.apps.listNamespacedReplicaSet(
      {
        namespace: ctx.namespace,
        labelSelector: k8s.toLabelSelector(
          dep.spec?.selector?.matchLabels,
          ctx.component,
        ),
      },
      reqOpts,
    );
    const revisions = rsList.items
      .map((rs) => {
        const revision = k8s.parseRevision(rs.metadata?.annotations);
        return {
          revision,
          name: rs.metadata?.name ?? "",
          image: rs.spec?.template?.spec?.containers?.[0]?.image ?? "",
          desiredReplicas: rs.spec?.replicas ?? 0,
          readyReplicas: rs.status?.readyReplicas ?? 0,
          createdAt: formatTimestamp(rs.metadata?.creationTimestamp),
          active: revision === currentRevision && revision > 0,
        };
      })
      .sort((a, b) => b.revision - a.revision);

    return { currentRevision, revisions };
  });
