import { defineComponent } from "@moonrake/plugin";
import { z } from "zod";
import { k8s } from "./k8s.ts";

export const appSettings = z.object({
  sourceType: z.enum(["image", "github"]).default("image").meta({
    title: "Source Type",
    description:
      "Deployment source: container registry image or GitHub repository",
    widget: "select",
    group: "Source",
  }),
  image: z
    .string()
    .default("nginx:alpine")
    .meta({
      title: "Container Image",
      description: "Container image repository (or repository:tag)",
      examples: ["ghcr.io/org/app", "nginx:alpine"],
      widget: "text",
      group: "Source",
      placeholder: "ghcr.io/org/app",
    }),
  tag: z
    .string()
    .default("latest")
    .meta({
      title: "Image Tag",
      description: "Container image tag",
      examples: ["v1.0.0", "latest"],
      widget: "text",
      group: "Source",
      placeholder: "v1.0.0",
    }),
  githubRepo: z
    .string()
    .default("")
    .meta({
      title: "GitHub Repository",
      description: "GitHub repository in owner/repo format",
      examples: ["owner/repo"],
      widget: "text",
      group: "Source",
      placeholder: "owner/repo",
    }),
  branch: z
    .string()
    .default("main")
    .meta({
      title: "Git Branch",
      description: "Git branch tracked for GitHub deployments",
      examples: ["main"],
      widget: "text",
      group: "Source",
      placeholder: "main",
    }),
  port: z
    .number()
    .int()
    .min(1)
    .max(65535)
    .default(8080)
    .meta({
      title: "Port",
      description: "Container HTTP port",
      examples: [8080, 3000],
      widget: "number",
      group: "Runtime",
    }),
  replicas: z.number().int().min(0).max(100).default(1).meta({
    title: "Replicas",
    description: "Desired number of running pod replicas",
    widget: "number",
    group: "Scaling",
  }),
  command: z.array(z.string()).default([]).meta({
    title: "Command",
    description: "Optional container entrypoint command override",
    widget: "tags",
    group: "Runtime",
  }),
  args: z.array(z.string()).default([]).meta({
    title: "Arguments",
    description: "Optional container command arguments",
    widget: "tags",
    group: "Runtime",
  }),
  healthCheckPath: z
    .string()
    .default("")
    .meta({
      title: "Health Check Path",
      description: "HTTP readiness and liveness probe path (e.g. /healthz)",
      examples: ["/healthz"],
      widget: "text",
      group: "Runtime",
      placeholder: "/healthz",
    }),
  cpu: z
    .string()
    .default("250m")
    .meta({
      title: "CPU",
      description: "CPU resource request/limit (e.g. 250m, 1)",
      examples: ["250m", "500m", "1"],
      widget: "text",
      group: "Resources",
      placeholder: "250m",
    }),
  memory: z
    .string()
    .default("256Mi")
    .meta({
      title: "Memory",
      description: "Memory resource request/limit (e.g. 256Mi, 1Gi)",
      examples: ["256Mi", "512Mi", "1Gi"],
      widget: "text",
      group: "Resources",
      placeholder: "256Mi",
    }),
});

export const app = defineComponent({
  displayName: "App",
  description:
    "Containerized application deployed from a container registry image or GitHub repository",
  chart: "charts/app",
  settings: appSettings,
  outputs: {
    HOST: {
      description: "Cluster-internal DNS hostname for the app Service",
      source: "service:{{.instance}}:host",
    },
    PORT: {
      description: "Service port exposed by the application",
      source: "service:{{.instance}}:port",
    },
    INTERNAL_URL: {
      description: "In-cluster HTTP URL for service-to-service communication",
      source: "template:http://{{.outputs.HOST}}:{{.outputs.PORT}}",
    },
    URL: {
      description: "Primary HTTP URL for the application",
      source: "template:http://{{.outputs.HOST}}:{{.outputs.PORT}}",
    },
  },
  use: async ({ next }) => {
    const client = k8s.getClient();
    try {
      return await next({ k8s: client });
    } catch (err) {
      throw k8s.toPluginError(err);
    }
  },
});
