import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { requestJSON } from "./client";
import type { EnvVar, Instance, Release, Resources } from "./types";

export interface UpdateInstanceArgs {
  project: string;
  env: string;
  component: string;
  provider?: string;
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
  component: string;
}

export interface PromoteInstanceArgs {
  project: string;
  env: string;
  component: string;
  fromEnvironment: string;
}

export const list = (project: string, env: string) =>
  queryOptions({
    queryKey: ["projects", project, "environments", env, "instances"] as const,
    queryFn: () =>
      requestJSON<Instance[]>(
        `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances`,
      ),
  });

export const get = (project: string, env: string, component: string) =>
  queryOptions({
    queryKey: [
      "projects",
      project,
      "environments",
      env,
      "instances",
      component,
    ] as const,
    queryFn: () =>
      requestJSON<Instance>(
        `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(component)}`,
      ),
  });

export const update = mutationOptions({
  mutationFn: ({
    project,
    env,
    component,
    envVars,
    ...rest
  }: UpdateInstanceArgs) =>
    requestJSON<Instance>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(component)}`,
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
  mutationFn: ({ project, env, component }: RedeployInstanceArgs) =>
    requestJSON<Instance>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(component)}/redeploy`,
      { method: "POST" },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments", vars.env, "instances"],
    });
  },
});

export const promote = mutationOptions({
  mutationFn: ({
    project,
    env,
    component,
    fromEnvironment,
  }: PromoteInstanceArgs) =>
    requestJSON<Instance>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(component)}/promote`,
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
