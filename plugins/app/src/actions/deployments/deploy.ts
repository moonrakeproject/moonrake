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
    const dep = await ctx.k8s.getDeployment({
      namespace: ctx.namespace,
      name: ctx.component,
      signal: ctx.signal,
    });
    const nextImage = buildNextImage({
      currentImage: dep.image,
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
    if (nextImage.length > 0 && nextImage !== dep.image) {
      templatePatch["spec"] = {
        containers: [
          {
            name: dep.containerName,
            image: nextImage,
          },
        ],
      };
    }

    const updated = await ctx.k8s.patchDeployment({
      namespace: ctx.namespace,
      name: ctx.component,
      patch: {
        spec: {
          template: templatePatch,
        },
      },
      signal: ctx.signal,
    });

    if (input.image !== undefined || input.tag !== undefined) {
      const settingsPatch: Record<string, unknown> = {};
      if (input.image !== undefined) {
        settingsPatch["image"] = input.image;
      }
      if (input.tag !== undefined) {
        settingsPatch["tag"] = input.tag;
      }
      try {
        await ctx.k8s.patchInstance({
          namespace: ctx.namespace,
          name: ctx.component,
          patch: { spec: { settings: settingsPatch } },
          signal: ctx.signal,
        });
      } catch (err) {
        if (!k8s.isNotFoundError(err)) {
          throw err;
        }
      }
    }

    return {
      image: updated.image || nextImage,
      revision: updated.revision,
      restartedAt,
    };
  });
