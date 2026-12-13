import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { requestJSON, requestVoid } from "./client";
import type { Environment, EnvVar } from "./types";

export interface CreateEnvironmentArgs {
  project: string;
  name: string;
  displayName?: string;
  labels?: Record<string, string>;
  variables?: EnvVar[];
}

export interface UpdateEnvironmentArgs {
  project: string;
  env: string;
  displayName?: string;
  labels?: Record<string, string>;
  variables?: EnvVar[];
}

export interface DeleteEnvironmentArgs {
  project: string;
  env: string;
}

export const list = (project: string) =>
  queryOptions({
    queryKey: ["projects", project, "environments"] as const,
    queryFn: () =>
      requestJSON<Environment[]>(
        `/projects/${encodeURIComponent(project)}/environments`,
      ),
  });

export const create = mutationOptions({
  mutationFn: ({ project, ...body }: CreateEnvironmentArgs) =>
    requestJSON<Environment>(
      `/projects/${encodeURIComponent(project)}/environments`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  onSuccess: (data, vars) => {
    const queryKey = ["projects", vars.project, "environments"];
    queryClient.setQueryData<Environment[]>(queryKey, (old = []) =>
      [...old.filter((e) => e.name !== data.name), data].sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    );
    queryClient.invalidateQueries({ queryKey });
  },
});

export const update = mutationOptions({
  mutationFn: ({ project, env, ...body }: UpdateEnvironmentArgs) =>
    requestJSON<Environment>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments"],
    });
  },
});

export const remove = mutationOptions({
  mutationFn: ({ project, env }: DeleteEnvironmentArgs) =>
    requestVoid(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}`,
      { method: "DELETE" },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments"],
    });
  },
});
