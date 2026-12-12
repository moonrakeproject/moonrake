import { PatchStrategy } from "@kubernetes/client-node";
import { PluginError } from "@moonrake/plugin";
import { z } from "zod";
import { app } from "../../component.ts";
import { k8s } from "../../k8s.ts";

export const rollback = app.mutation
  .role("deployer")
  .displayName("Rollback")
  .description("Roll back the Deployment to a previous ReplicaSet revision")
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
    const reqOpts = k8s.withAbortSignal(ctx.signal);
    const dep = await ctx.k8s.apps.readNamespacedDeployment(
      { name: ctx.component, namespace: ctx.namespace },
      reqOpts,
    );
    const currentRevision = k8s.parseRevision(dep.metadata?.annotations);
    const containerName =
      dep.spec?.template?.spec?.containers?.[0]?.name || "app";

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
    const replicaSets = rsList.items
      .map((rs) => {
        const containers = (rs.spec?.template?.spec?.containers ?? [])
          .filter((c) => c.name.length > 0 || (c.image ?? "").length > 0)
          .map((c) => ({ name: c.name, image: c.image ?? "" }));
        return {
          revision: k8s.parseRevision(rs.metadata?.annotations),
          image: containers[0]?.image ?? "",
          containers,
        };
      })
      .sort((a, b) => b.revision - a.revision);

    const target =
      input.revision !== undefined
        ? replicaSets.find((rs) => rs.revision === input.revision)
        : replicaSets.find(
            (rs) => rs.revision > 0 && rs.revision < currentRevision,
          );

    if (!target) {
      throw new PluginError(
        "NOT_FOUND",
        input.revision !== undefined
          ? `Revision ${input.revision} not found for deployment "${ctx.component}"`
          : `No previous revision available to roll back deployment "${ctx.component}"`,
      );
    }

    const containersPatch =
      target.containers.length > 0
        ? target.containers
        : [{ name: containerName, image: target.image }];

    const updated = await ctx.k8s.apps.patchNamespacedDeployment(
      {
        name: ctx.component,
        namespace: ctx.namespace,
        body: {
          spec: {
            template: {
              metadata: {
                annotations: {
                  "moonrake.io/rolledBackFromRevision": String(currentRevision),
                  "moonrake.io/rolledBackToRevision": String(target.revision),
                },
              },
              spec: {
                containers: containersPatch,
              },
            },
          },
        },
      },
      k8s.withAbortSignal(ctx.signal, PatchStrategy.StrategicMergePatch),
    );

    return {
      targetRevision: target.revision,
      image:
        updated.spec?.template?.spec?.containers?.[0]?.image || target.image,
      revision: k8s.parseRevision(updated.metadata?.annotations),
    };
  });
