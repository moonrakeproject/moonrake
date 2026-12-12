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
    const updated = await ctx.k8s.patchDeployment({
      namespace: ctx.namespace,
      name: ctx.component,
      patch: {
        spec: {
          replicas: input.replicas,
        },
      },
      signal: ctx.signal,
    });

    try {
      await ctx.k8s.patchInstance({
        namespace: ctx.namespace,
        name: ctx.component,
        patch: {
          spec: {
            settings: {
              replicas: input.replicas,
            },
          },
        },
        signal: ctx.signal,
      });
    } catch (err) {
      if (!k8s.isNotFoundError(err)) {
        throw err;
      }
    }

    return {
      replicas: updated.desiredReplicas,
      readyReplicas: updated.readyReplicas,
    };
  });
