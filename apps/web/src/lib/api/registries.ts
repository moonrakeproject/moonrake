import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { requestJSON, requestVoid } from "./client";
import type { AvailableRegistry, Registry } from "./types";

export interface UpsertRegistryArgs {
  name: string;
  server: string;
  username: string;
  password: string;
  /** Shared registries only: projects allowed to use it; empty means all. */
  projects?: string[];
}

export interface UpsertProjectRegistryArgs extends UpsertRegistryArgs {
  project: string;
}

export interface RemoveProjectRegistryArgs {
  project: string;
  name: string;
}

const base = (project?: string) =>
  project ? `/projects/${encodeURIComponent(project)}/registries` : "/registries";

const invalidate = (project?: string) => {
  queryClient.invalidateQueries({ queryKey: ["registries"] });
  if (project) {
    queryClient.invalidateQueries({ queryKey: ["projects", project, "registries"] });
  } else {
    queryClient.invalidateQueries({
      predicate: (q) => q.queryKey[0] === "projects" && q.queryKey[2] === "registries",
    });
  }
};

/** Shared registries, in the operator's namespace. */
export const list = () =>
  queryOptions({
    queryKey: ["registries"] as const,
    queryFn: () => requestJSON<Registry[]>(base()),
  });

export const create = mutationOptions({
  mutationFn: (args: UpsertRegistryArgs) =>
    requestJSON<Registry>(base(), { method: "POST", body: JSON.stringify(args) }),
  onSuccess: () => invalidate(),
});

export const remove = mutationOptions({
  mutationFn: (name: string) =>
    requestVoid(`${base()}/${encodeURIComponent(name)}`, { method: "DELETE" }),
  onSuccess: () => invalidate(),
});

/** A project's own registries, in its namespace. */
export const listForProject = (project: string) =>
  queryOptions({
    queryKey: ["projects", project, "registries", "own"] as const,
    queryFn: () => requestJSON<Registry[]>(base(project)),
  });

export const createForProject = mutationOptions({
  mutationFn: ({ project, ...args }: UpsertProjectRegistryArgs) =>
    requestJSON<Registry>(base(project), { method: "POST", body: JSON.stringify(args) }),
  onSuccess: (_data, vars) => invalidate(vars.project),
});

export const removeForProject = mutationOptions({
  mutationFn: ({ project, name }: RemoveProjectRegistryArgs) =>
    requestVoid(`${base(project)}/${encodeURIComponent(name)}`, { method: "DELETE" }),
  onSuccess: (_data, vars) => invalidate(vars.project),
});

/** Registries a project's Components can pull with: its own and allowed shared ones. */
export const available = (project: string) =>
  queryOptions({
    queryKey: ["projects", project, "registries", "available"] as const,
    queryFn: () => requestJSON<AvailableRegistry[]>(`${base(project)}/available`),
  });
