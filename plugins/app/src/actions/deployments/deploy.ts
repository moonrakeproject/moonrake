import { PatchStrategy } from "@kubernetes/client-node";
import { z } from "zod";
import { app } from "../../component.ts";
import { k8s } from "../../k8s.ts";

interface BuildNextImageArgs {
  readonly currentImage: string;
  readonly image?: string;
  readonly tag?: string;
  readonly digest?: string;
}

function stripImageSuffix(image: string): string {
  const atIndex = image.indexOf("@");
  const withoutDigest = atIndex !== -1 ? image.slice(0, atIndex) : image;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  return lastColon > lastSlash
    ? withoutDigest.slice(0, lastColon)
    : withoutDigest;
}

function buildNextImage(args: BuildNextImageArgs): string {
  if (args.image && args.digest) {
    return `${args.image}@${args.digest}`;
  }
  if (args.image && args.tag) {
    return `${args.image}:${args.tag}`;
  }
  if (args.image) {
    return args.image;
  }
  if (args.digest) {
    return `${stripImageSuffix(args.currentImage)}@${args.digest}`;
  }
  if (args.tag) {
    return `${stripImageSuffix(args.currentImage)}:${args.tag}`;
  }
  return args.currentImage;
}

export const deploy = app.mutation
  .role("deployer")
  .displayName("Deploy")
  .description("Trigger a new rollout or update the container image/tag")
  .input(
    z.object({
      image: z.string().min(1).optional(),
      tag: z.string().min(1).optional(),
      digest: z.string().min(1).optional(),
      restart: z.boolean().default(true),
    }),
  )
  .output(
    z.object({
      image: z.string(),
      revision: z.number().int(),
      restartedAt: z.string(),
    }),
  )
  .handler(async ({ ctx, input }) => {
    const dep = await ctx.k8s.apps.readNamespacedDeployment(
      { name: ctx.component, namespace: ctx.namespace },
      k8s.withAbortSignal(ctx.signal),
    );
    const primary = dep.spec?.template?.spec?.containers?.[0];
    const currentImage = primary?.image ?? "";
    const containerName = primary?.name || "app";
    const nextImage = buildNextImage({
      currentImage,
      image: input.image,
      tag: input.tag,
      digest: input.digest,
    });
    const restartedAt = new Date().toISOString();

    const templatePatch: Record<string, unknown> = {
      metadata: {
        annotations: {
          "moonrake.io/restartedAt": restartedAt,
        },
      },
    };
    if (nextImage.length > 0 && nextImage !== currentImage) {
      templatePatch["spec"] = {
        containers: [{ name: containerName, image: nextImage }],
      };
    }

    const updated = await ctx.k8s.apps.patchNamespacedDeployment(
      {
        name: ctx.component,
        namespace: ctx.namespace,
        body: { spec: { template: templatePatch } },
      },
      k8s.withAbortSignal(ctx.signal, PatchStrategy.StrategicMergePatch),
    );

    if (input.image !== undefined || input.tag !== undefined) {
      const settingsPatch: Record<string, unknown> = {};
      if (input.image !== undefined) {
        settingsPatch["image"] = input.image;
      }
      if (input.tag !== undefined) {
        settingsPatch["tag"] = input.tag;
      }
      try {
        await ctx.k8s.customObjects.patchNamespacedCustomObject(
          {
            group: "moonrake.io",
            version: "v1alpha1",
            namespace: ctx.namespace,
            plural: "instances",
            name: ctx.component,
            body: { spec: { settings: settingsPatch } },
          },
          k8s.withAbortSignal(ctx.signal, PatchStrategy.MergePatch),
        );
      } catch (err) {
        if (!k8s.isNotFound(err)) {
          throw err;
        }
      }
    }

    return {
      image: updated.spec?.template?.spec?.containers?.[0]?.image || nextImage,
      revision: k8s.parseRevision(updated.metadata?.annotations),
      restartedAt,
    };
  });
