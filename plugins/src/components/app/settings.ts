import { z } from "zod";
import { settingPatterns } from "../validation.ts";

export const settings = z.object({
  sourceType: z.enum(["image", "github"]).default("image").meta({
    title: "Source Type",
    description:
      "Deployment source: container registry image or GitHub repository",
    group: "Source",
  }),
  image: z
    .string()
    .default("nginx:alpine")
    .meta({
      title: "Container Image",
      description: "Container image repository (or repository:tag)",
      examples: ["ghcr.io/org/app", "nginx:alpine"],
      group: "Source",
    }),
  tag: z
    .string()
    .default("latest")
    .meta({
      title: "Image Tag",
      description: "Container image tag",
      examples: ["v1.0.0", "latest"],
      group: "Source",
    }),
  githubRepo: z
    .string()
    .default("")
    .meta({
      title: "GitHub Repository",
      description: "GitHub repository in owner/repo format",
      examples: ["owner/repo"],
      group: "Source",
    }),
  branch: z
    .string()
    .default("main")
    .meta({
      title: "Git Branch",
      description: "Git branch tracked for GitHub deployments",
      examples: ["main"],
      group: "Source",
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
      group: "Runtime",
    }),
  replicas: z.number().int().min(0).max(100).default(1).meta({
    title: "Replicas",
    description: "Desired number of running replicas",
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
      group: "Runtime",
    }),
  cpu: z
    .string()
    .regex(settingPatterns.k8sCpu, "Must be a CPU quantity like 250m or 1")
    .default("250m")
    .meta({
      title: "CPU",
      description: "CPU resource request/limit (e.g. 250m, 1)",
      examples: ["250m", "500m", "1"],
      group: "Resources",
    }),
  memory: z
    .string()
    .regex(settingPatterns.k8sMemory, "Must be a memory quantity like 256Mi")
    .default("256Mi")
    .meta({
      title: "Memory",
      description: "Memory resource request/limit (e.g. 256Mi, 1Gi)",
      examples: ["256Mi", "512Mi", "1Gi"],
      group: "Resources",
    }),
});

export const appSettings = settings;
