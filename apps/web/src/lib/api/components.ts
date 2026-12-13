import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { requestJSON, requestVoid } from "./client";
import type {
  Component,
  EnvVar,
  HealthCheck,
  Position,
  Resources,
  Source,
} from "./types";

export interface CreateLegacyComponentArgs {
  project: string;
  name: string;
  displayName?: string;
  position?: Position;
  source: Source;
  port: number;
  healthCheck?: HealthCheck;
  replicas?: number;
  resources?: Resources;
  env?: EnvVar[];
}

export interface CreatePluginComponentArgs {
  project: string;
  name: string;
  displayName?: string;
  position?: Position;
  plugin: string;
  componentType: string;
  provider?: string;
  schemaVersion?: number;
  settings?: Record<string, unknown>;
}

export type CreateComponentArgs =
  | CreateLegacyComponentArgs
  | CreatePluginComponentArgs;

export interface UpdateComponentArgs {
  project: string;
  component: string;
  displayName?: string;
  position?: Position;
  source?: Source;
  port?: number;
  healthCheck?: HealthCheck;
  clearHealthCheck?: boolean;
  replicas?: number;
  resources?: Resources;
  clearResources?: boolean;
  env?: EnvVar[];
  schemaVersion?: number;
  settings?: Record<string, unknown>;
}

export interface DeleteComponentArgs {
  project: string;
  component: string;
}

export const list = (project: string) =>
  queryOptions({
    queryKey: ["projects", project, "components"] as const,
    queryFn: () =>
      requestJSON<Component[]>(
        `/projects/${encodeURIComponent(project)}/components`,
      ),
  });

export const get = (project: string, component: string) =>
  queryOptions({
    queryKey: ["projects", project, "components", component] as const,
    queryFn: () =>
      requestJSON<Component>(
        `/projects/${encodeURIComponent(project)}/components/${encodeURIComponent(component)}`,
      ),
  });

export const create = mutationOptions({
  mutationFn: ({ project, ...body }: CreateComponentArgs) =>
    requestJSON<Component>(`/projects/${encodeURIComponent(project)}/components`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "components"],
    });
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments"],
    });
  },
});

export const update = mutationOptions({
  mutationFn: ({ project, component, ...body }: UpdateComponentArgs) =>
    requestJSON<Component>(
      `/projects/${encodeURIComponent(project)}/components/${encodeURIComponent(component)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "components"],
    });
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "components", vars.component],
    });
  },
});

export const remove = mutationOptions({
  mutationFn: ({ project, component }: DeleteComponentArgs) =>
    requestVoid(
      `/projects/${encodeURIComponent(project)}/components/${encodeURIComponent(component)}`,
      { method: "DELETE" },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "components"],
    });
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments"],
    });
  },
});
