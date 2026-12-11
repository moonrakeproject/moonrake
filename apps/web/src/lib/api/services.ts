import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { requestJSON, requestVoid } from "./client";
import type {
  EnvVar,
  HealthCheck,
  Position,
  Resources,
  Service,
  Source,
} from "./types";

export interface CreateLegacyServiceArgs {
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

export interface CreatePluginServiceArgs {
  project: string;
  name: string;
  displayName?: string;
  position?: Position;
  plugin: string;
  serviceType: string;
  schemaVersion?: number;
  settings?: Record<string, unknown>;
}

export type CreateServiceArgs =
  | CreateLegacyServiceArgs
  | CreatePluginServiceArgs;

export interface UpdateServiceArgs {
  project: string;
  service: string;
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

export interface DeleteServiceArgs {
  project: string;
  service: string;
}

export const list = (project: string) =>
  queryOptions({
    queryKey: ["projects", project, "services"] as const,
    queryFn: () =>
      requestJSON<Service[]>(
        `/projects/${encodeURIComponent(project)}/services`,
      ),
  });

export const get = (project: string, service: string) =>
  queryOptions({
    queryKey: ["projects", project, "services", service] as const,
    queryFn: () =>
      requestJSON<Service>(
        `/projects/${encodeURIComponent(project)}/services/${encodeURIComponent(service)}`,
      ),
  });

export const create = mutationOptions({
  mutationFn: ({ project, ...body }: CreateServiceArgs) =>
    requestJSON<Service>(`/projects/${encodeURIComponent(project)}/services`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "services"],
    });
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments"],
    });
  },
});

export const update = mutationOptions({
  mutationFn: ({ project, service, ...body }: UpdateServiceArgs) =>
    requestJSON<Service>(
      `/projects/${encodeURIComponent(project)}/services/${encodeURIComponent(service)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "services"],
    });
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "services", vars.service],
    });
  },
});

export const remove = mutationOptions({
  mutationFn: ({ project, service }: DeleteServiceArgs) =>
    requestVoid(
      `/projects/${encodeURIComponent(project)}/services/${encodeURIComponent(service)}`,
      { method: "DELETE" },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "services"],
    });
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments"],
    });
  },
});
