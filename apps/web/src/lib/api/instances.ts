import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { requestJSON } from "./client";
import type { EnvVar, Release, Resources, ServiceInstance } from "./types";

export interface UpdateInstanceArgs {
  project: string;
  env: string;
  service: string;
  release?: Release;
  schemaVersion?: number;
  settings?: Record<string, unknown>;
  replicas?: number;
  clearReplicas?: boolean;
  resources?: Resources;
  clearResources?: boolean;
  envVars?: EnvVar[];
  domains?: string[];
}

export interface RedeployInstanceArgs {
  project: string;
  env: string;
  service: string;
}

export interface PromoteInstanceArgs {
  project: string;
  env: string;
  service: string;
  fromEnvironment: string;
}

export const list = (project: string, env: string) =>
  queryOptions({
    queryKey: ["projects", project, "environments", env, "instances"] as const,
    queryFn: () =>
      requestJSON<ServiceInstance[]>(
        `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances`,
      ),
  });

export const get = (project: string, env: string, service: string) =>
  queryOptions({
    queryKey: [
      "projects",
      project,
      "environments",
      env,
      "instances",
      service,
    ] as const,
    queryFn: () =>
      requestJSON<ServiceInstance>(
        `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(service)}`,
      ),
  });

export const update = mutationOptions({
  mutationFn: ({
    project,
    env,
    service,
    envVars,
    ...rest
  }: UpdateInstanceArgs) =>
    requestJSON<ServiceInstance>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(service)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          ...rest,
          ...(envVars !== undefined ? { env: envVars } : {}),
        }),
      },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments", vars.env, "instances"],
    });
  },
});

export const redeploy = mutationOptions({
  mutationFn: ({ project, env, service }: RedeployInstanceArgs) =>
    requestJSON<ServiceInstance>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(service)}/redeploy`,
      { method: "POST" },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments", vars.env, "instances"],
    });
  },
});

export const promote = mutationOptions({
  mutationFn: ({ project, env, service, fromEnvironment }: PromoteInstanceArgs) =>
    requestJSON<ServiceInstance>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(service)}/promote`,
      {
        method: "POST",
        body: JSON.stringify({ fromEnvironment }),
      },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments", vars.env, "instances"],
    });
  },
});
