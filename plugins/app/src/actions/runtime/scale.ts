import { PatchStrategy } from "@kubernetes/client-node";
import { z } from "zod";
import { app } from "../../component.ts";
import { k8s } from "../../k8s.ts";

export const scale = app.mutation
  .role("deployer")
  .displayName("Scale")
  .description("Scale Deployment replicas for the app")
  .input(
    z.object({
      replicas: z.number().int().min(0).max(100),
    }),
  )
  .output(
    z.object({
      replicas: z.number().int(),
      readyReplicas: z.number().int(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    const updated = await ctx.k8s.apps.patchNamespacedDeployment(
      {
        name: ctx.component,
        namespace: ctx.namespace,
        body: { spec: { replicas: input.replicas } },
      },
      k8s.withAbortSignal(ctx.signal, PatchStrategy.StrategicMergePatch),
    );

    try {
      await ctx.k8s.customObjects.patchNamespacedCustomObject(
        {
          group: "moonrake.io",
          version: "v1alpha1",
          namespace: ctx.namespace,
          plural: "instances",
          name: ctx.component,
          body: { spec: { settings: { replicas: input.replicas } } },
        },
        k8s.withAbortSignal(ctx.signal, PatchStrategy.MergePatch),
      );
    } catch (err) {
      if (!k8s.isNotFound(err)) {
        throw err;
      }
    }

    return {
      replicas: updated.spec?.replicas ?? input.replicas,
      readyReplicas: updated.status?.readyReplicas ?? 0,
    };
  });
