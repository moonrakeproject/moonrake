import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { requestJSON, requestVoid } from "./client";
import type { EnvVar, Project } from "./types";

export interface CreateProjectArgs {
  name: string;
  displayName?: string;
  labels?: Record<string, string>;
  variables?: EnvVar[];
  createDefaultEnvironment?: boolean;
}

export interface UpdateProjectArgs {
  name: string;
  displayName?: string;
  labels?: Record<string, string>;
  variables?: EnvVar[];
}

export const list = () =>
  queryOptions({
    queryKey: ["projects"] as const,
    queryFn: () => requestJSON<Project[]>("/projects"),
  });

export const get = (name: string) =>
  queryOptions({
    queryKey: ["projects", name] as const,
    queryFn: () =>
      requestJSON<Project>(`/projects/${encodeURIComponent(name)}`),
  });

export const create = mutationOptions({
  mutationFn: (args: CreateProjectArgs) =>
    requestJSON<Project>("/projects", {
      method: "POST",
      body: JSON.stringify(args),
    }),
  onSuccess: () => {
    queryClient.invalidateQueries({ queryKey: ["projects"] });
  },
});

export const update = mutationOptions({
  mutationFn: ({ name, ...body }: UpdateProjectArgs) =>
    requestJSON<Project>(`/projects/${encodeURIComponent(name)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({ queryKey: ["projects"] });
    queryClient.invalidateQueries({ queryKey: ["projects", vars.name] });
  },
});

export const remove = mutationOptions({
  mutationFn: (name: string) =>
    requestVoid(`/projects/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  onSuccess: () => {
    queryClient.invalidateQueries({ queryKey: ["projects"] });
  },
});
