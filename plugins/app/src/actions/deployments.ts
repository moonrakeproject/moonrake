import { PluginError } from "@moonrake/plugin";
import { z } from "zod";
import { app } from "../component.ts";
import { k8s } from "../k8s.ts";

interface BuildNextImageArgs {
  readonly currentImage: string;
  readonly image?: string;
  readonly tag?: string;
  readonly digest?: string;
}

function replaceImageTag(currentImage: string, newTag: string): string {
  const atIndex = currentImage.indexOf("@");
  const withoutDigest =
    atIndex !== -1 ? currentImage.slice(0, atIndex) : currentImage;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  const repository =
    lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest;
  return `${repository}:${newTag}`;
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
    const atIndex = args.currentImage.indexOf("@");
    const withoutDigest =
      atIndex !== -1 ? args.currentImage.slice(0, atIndex) : args.currentImage;
    const lastSlash = withoutDigest.lastIndexOf("/");
    const lastColon = withoutDigest.lastIndexOf(":");
    const repo =
      lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest;
    return `${repo}@${args.digest}`;
  }
  if (args.tag) {
    return replaceImageTag(args.currentImage, args.tag);
  }
  return args.currentImage;
}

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
