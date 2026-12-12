import type { V1Deployment } from "@kubernetes/client-node";
import { z } from "zod";
import { app } from "../../component.ts";
import { k8s } from "../../k8s.ts";

function formatTimestamp(value: Date | string | undefined): string | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function resolvePhase(dep: V1Deployment): string {
  const desired = dep.spec?.replicas ?? 1;
  if (desired === 0) {
    return "scaled-to-zero";
  }
  const conditions = dep.status?.conditions ?? [];
  const availableCond = conditions.find((c) => c.type === "Available");
  const progressingCond = conditions.find((c) => c.type === "Progressing");
  if (progressingCond?.reason === "ProgressDeadlineExceeded") {
    return "failed";
  }
  const ready = dep.status?.readyReplicas ?? 0;
  const updated = dep.status?.updatedReplicas ?? 0;
  if (
    ready >= desired &&
    updated >= desired &&
    (availableCond === undefined || availableCond.status === "True")
  ) {
    return "running";
  }
  return "deploying";
}

export const status = app.query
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
    const reqOpts = k8s.withAbortSignal(ctx.signal);
    const dep = await ctx.k8s.apps.readNamespacedDeployment(
      { name: ctx.component, namespace: ctx.namespace },
      reqOpts,
    );
    const podList = await ctx.k8s.core.listNamespacedPod(
      {
        namespace: ctx.namespace,
        labelSelector: k8s.toLabelSelector(
          dep.spec?.selector?.matchLabels,
          ctx.component,
        ),
      },
      reqOpts,
    );
    return {
      phase: resolvePhase(dep),
      image: dep.spec?.template?.spec?.containers?.[0]?.image ?? "",
      revision: k8s.parseRevision(dep.metadata?.annotations),
      desiredReplicas: dep.spec?.replicas ?? 1,
      readyReplicas: dep.status?.readyReplicas ?? 0,
      availableReplicas: dep.status?.availableReplicas ?? 0,
      updatedReplicas: dep.status?.updatedReplicas ?? 0,
      pods: podList.items.map((pod) => {
        const statuses = pod.status?.containerStatuses ?? [];
        return {
          name: pod.metadata?.name ?? "",
          phase:
            pod.status?.phase && pod.status.phase.length > 0
              ? pod.status.phase
              : "Unknown",
          ready: statuses.length > 0 && statuses.every((cs) => cs.ready),
          restarts: statuses.reduce(
            (sum, cs) =>
              sum + (Number.isFinite(cs.restartCount) ? cs.restartCount : 0),
            0,
          ),
          image: pod.spec?.containers?.[0]?.image ?? "",
          startedAt: formatTimestamp(pod.status?.startTime),
        };
      }),
    };
  });
