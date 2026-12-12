import {
  defineAction,
  defineComponentType,
  defineOutput,
  definePanel,
  definePlugin,
  defineSettings,
} from "@moonrake/plugin";
import { z } from "zod";
import { K8sApiError, type K8sDeployment, k8s } from "./k8s.ts";

export const appSettings = defineSettings(
  z.object({
    sourceType: z
      .enum(["image", "github"])
      .default("image")
      .describe(
        "Deployment source: container registry image or GitHub repository",
      ),
    image: z
      .string()
      .default("nginx:alpine")
      .describe("Container image repository (or repository:tag)"),
    tag: z.string().default("latest").describe("Container image tag"),
    githubRepo: z
      .string()
      .default("")
      .describe("GitHub repository in owner/repo format"),
    branch: z
      .string()
      .default("main")
      .describe("Git branch tracked for GitHub deployments"),
    port: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .default(8080)
      .describe("Container HTTP port"),
    replicas: z
      .number()
      .int()
      .min(0)
      .max(100)
      .default(1)
      .describe("Desired number of running pod replicas"),
    command: z
      .array(z.string())
      .default([])
      .describe("Optional container entrypoint command override"),
    args: z
      .array(z.string())
      .default([])
      .describe("Optional container command arguments"),
    healthCheckPath: z
      .string()
      .default("")
      .describe("HTTP readiness and liveness probe path (e.g. /healthz)"),
    cpu: z
      .string()
      .default("250m")
      .describe("CPU resource request/limit (e.g. 250m, 1)"),
    memory: z
      .string()
      .default("256Mi")
      .describe("Memory resource request/limit (e.g. 256Mi, 1Gi)"),
  }),
  {
    sourceType: { widget: "select", group: "Source", order: 1 },
    image: {
      widget: "text",
      group: "Source",
      order: 2,
      placeholder: "ghcr.io/org/app",
    },
    tag: { widget: "text", group: "Source", order: 3, placeholder: "v1.0.0" },
    githubRepo: {
      widget: "text",
      group: "Source",
      order: 4,
      placeholder: "owner/repo",
    },
    branch: { widget: "text", group: "Source", order: 5, placeholder: "main" },
    port: { widget: "number", group: "Runtime", order: 6 },
    replicas: { widget: "number", group: "Scaling", order: 7 },
    command: { widget: "tags", group: "Runtime", order: 8 },
    args: { widget: "tags", group: "Runtime", order: 9 },
    healthCheckPath: {
      widget: "text",
      group: "Runtime",
      order: 10,
      placeholder: "/healthz",
    },
    cpu: { widget: "text", group: "Resources", order: 11, placeholder: "250m" },
    memory: {
      widget: "text",
      group: "Resources",
      order: 12,
      placeholder: "256Mi",
    },
  },
);

function resolvePhase(dep: K8sDeployment): string {
  if (dep.desiredReplicas === 0) {
    return "scaled-to-zero";
  }
  const availableCond = dep.conditions.find((c) => c.type === "Available");
  const progressingCond = dep.conditions.find((c) => c.type === "Progressing");
  if (progressingCond?.reason === "ProgressDeadlineExceeded") {
    return "failed";
  }
  if (
    dep.readyReplicas >= dep.desiredReplicas &&
    dep.updatedReplicas >= dep.desiredReplicas &&
    (availableCond === undefined || availableCond.status === "True")
  ) {
    return "running";
  }
  return "deploying";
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

function buildNextImage(args: {
  currentImage: string;
  image?: string;
  tag?: string;
  digest?: string;
}): string {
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

const appComponentType = defineComponentType({
  id: "app",
  displayName: "App",
  description:
    "Containerized application deployed from a container registry image or GitHub repository",
  schemaVersion: 1,
  settings: appSettings,
  chart: "charts/app",
  outputs: [
    defineOutput({
      name: "HOST",
      description: "Cluster-internal DNS hostname for the app Service",
      sensitive: false,
      source: "service:{{.instance}}:host",
    }),
    defineOutput({
      name: "PORT",
      description: "Service port exposed by the application",
      sensitive: false,
      source: "service:{{.instance}}:port",
    }),
    defineOutput({
      name: "INTERNAL_URL",
      description: "In-cluster HTTP URL for service-to-service communication",
      sensitive: false,
      source: "template:http://{{.outputs.HOST}}:{{.outputs.PORT}}",
    }),
    defineOutput({
      name: "URL",
      description: "Primary HTTP URL for the application",
      sensitive: false,
      source: "template:http://{{.outputs.HOST}}:{{.outputs.PORT}}",
    }),
  ],
});

const getStatusAction = defineAction({
  id: "get-status",
  displayName: "Get Status",
  description: "Read Deployment rollout state and pod health for the app",
  componentTypes: ["app"],
  role: "viewer",
  mutating: false,
  input: z.object({}),
  output: z.object({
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
  handler: async (ctx) => {
    const client = k8s.getDefaultClient();
    const dep = await client.getDeployment({
      namespace: ctx.namespace,
      name: ctx.component,
      signal: ctx.signal,
    });
    const selector =
      Object.keys(dep.matchLabels).length > 0
        ? k8s.toLabelSelector(dep.matchLabels)
        : `app.kubernetes.io/instance=${ctx.component}`;
    const pods = await client.listPods({
      namespace: ctx.namespace,
      labelSelector: selector,
      signal: ctx.signal,
    });
    return {
      phase: resolvePhase(dep),
      image: dep.image,
      revision: dep.revision,
      desiredReplicas: dep.desiredReplicas,
      readyReplicas: dep.readyReplicas,
      availableReplicas: dep.availableReplicas,
      updatedReplicas: dep.updatedReplicas,
      pods: [...pods],
    };
  },
});

const listDeploymentsAction = defineAction({
  id: "list-deployments",
  displayName: "List Deployments",
  description: "List ReplicaSet rollout revisions for the app",
  componentTypes: ["app"],
  role: "viewer",
  mutating: false,
  input: z.object({}),
  output: z.object({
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
  handler: async (ctx) => {
    const client = k8s.getDefaultClient();
    const dep = await client.getDeployment({
      namespace: ctx.namespace,
      name: ctx.component,
      signal: ctx.signal,
    });
    const selector =
      Object.keys(dep.matchLabels).length > 0
        ? k8s.toLabelSelector(dep.matchLabels)
        : `app.kubernetes.io/instance=${ctx.component}`;
    const replicaSets = await client.listReplicaSets({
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
  },
});

const deployAction = defineAction({
  id: "deploy",
  displayName: "Deploy",
  description: "Trigger a new rollout or update the container image/tag",
  componentTypes: ["app"],
  role: "deployer",
  mutating: true,
  input: z.object({
    image: z.string().min(1).optional(),
    tag: z.string().min(1).optional(),
    digest: z.string().min(1).optional(),
    restart: z.boolean().default(true),
  }),
  output: z.object({
    image: z.string(),
    revision: z.number().int(),
    restartedAt: z.string(),
  }),
  handler: async (ctx, input) => {
    const client = k8s.getDefaultClient();
    const dep = await client.getDeployment({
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

    const updated = await client.patchDeployment({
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
        await client.patchInstance({
          namespace: ctx.namespace,
          name: ctx.component,
          patch: { spec: { settings: settingsPatch } },
          signal: ctx.signal,
        });
      } catch (err) {
        if (!(err instanceof K8sApiError && err.status === 404)) {
          throw err;
        }
      }
    }

    return {
      image: updated.image || nextImage,
      revision: updated.revision,
      restartedAt,
    };
  },
});

const scaleAction = defineAction({
  id: "scale",
  displayName: "Scale",
  description: "Scale Deployment replicas for the app",
  componentTypes: ["app"],
  role: "deployer",
  mutating: true,
  input: z.object({
    replicas: z.number().int().min(0).max(100),
  }),
  output: z.object({
    replicas: z.number().int(),
    readyReplicas: z.number().int(),
  }),
  handler: async (ctx, input) => {
    const client = k8s.getDefaultClient();
    const updated = await client.patchDeployment({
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
      await client.patchInstance({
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
      if (!(err instanceof K8sApiError && err.status === 404)) {
        throw err;
      }
    }

    return {
      replicas: updated.desiredReplicas,
      readyReplicas: updated.readyReplicas,
    };
  },
});

const rollbackAction = defineAction({
  id: "rollback",
  displayName: "Rollback",
  description: "Roll back the Deployment to a previous ReplicaSet revision",
  componentTypes: ["app"],
  role: "deployer",
  mutating: true,
  input: z.object({
    revision: z.number().int().min(1).optional(),
  }),
  output: z.object({
    targetRevision: z.number().int(),
    image: z.string(),
    revision: z.number().int(),
  }),
  handler: async (ctx, input) => {
    const client = k8s.getDefaultClient();
    const dep = await client.getDeployment({
      namespace: ctx.namespace,
      name: ctx.component,
      signal: ctx.signal,
    });
    const selector =
      Object.keys(dep.matchLabels).length > 0
        ? k8s.toLabelSelector(dep.matchLabels)
        : `app.kubernetes.io/instance=${ctx.component}`;
    const replicaSets = await client.listReplicaSets({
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
      throw new Error(
        input.revision !== undefined
          ? `Revision ${input.revision} not found for deployment "${ctx.component}"`
          : `No previous revision available to roll back deployment "${ctx.component}"`,
      );
    }

    const containersPatch =
      target.containers.length > 0
        ? target.containers.map((c) => ({ name: c.name, image: c.image }))
        : [{ name: dep.containerName, image: target.image }];

    const updated = await client.patchDeployment({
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
  },
});

const overviewPanel = definePanel({
  id: "overview",
  title: "Overview",
  componentTypes: ["app"],
  entrypoint: "src/panels/overview.tsx",
  requiredAction: "get-status",
});

const deploymentsPanel = definePanel({
  id: "deployments",
  title: "Deployments",
  componentTypes: ["app"],
  entrypoint: "src/panels/deployments.tsx",
  requiredAction: "list-deployments",
});

export const plugin = definePlugin({
  name: "app",
  displayName: "App",
  description:
    "Deploy and operate containerized apps from container images or GitHub repositories",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-app",
  backend: {
    chart: "charts/backend",
    port: 8080,
  },
  componentTypes: [appComponentType],
  panels: [overviewPanel, deploymentsPanel],
  actions: [
    getStatusAction,
    listDeploymentsAction,
    deployAction,
    scaleAction,
    rollbackAction,
  ],
  permissions: [
    {
      apiGroups: ["apps"],
      resources: ["deployments"],
      verbs: ["get", "list", "patch"],
    },
    {
      apiGroups: ["apps"],
      resources: ["replicasets"],
      verbs: ["get", "list"],
    },
    {
      apiGroups: [""],
      resources: ["pods"],
      verbs: ["get", "list"],
    },
    {
      apiGroups: ["moonrake.io"],
      resources: ["instances"],
      verbs: ["get", "list", "patch"],
    },
  ],
});

export default plugin;
