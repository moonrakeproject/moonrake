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

    const target =
      input.revision !== undefined
        ? replicaSets.find((rs) => rs.revision === input.revision)
        : replicaSets.find(
            (rs) => rs.revision > 0 && rs.revision < dep.revision,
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
        ? target.containers.map((c) => ({ name: c.name, image: c.image }))
        : [{ name: dep.containerName, image: target.image }];

    const updated = await ctx.k8s.patchDeployment({
      namespace: ctx.namespace,
      name: ctx.component,
      patch: {
        spec: {
          template: {
            metadata: {
              annotations: {
                "moonrake.io/rolledBackFromRevision": String(dep.revision),
                "moonrake.io/rolledBackToRevision": String(target.revision),
              },
            },
            spec: {
              containers: containersPatch,
            },
          },
        },
      },
      signal: ctx.signal,
    });

    return {
      targetRevision: target.revision,
      image: updated.image || target.image,
      revision: updated.revision,
    };
  });
