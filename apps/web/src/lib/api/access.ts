import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { requestJSON, requestVoid } from "./client";
import type {
  AccessActionGrant,
  AccessBinding,
  AccessSubject,
  BuiltinRole,
  ClusterAccessList,
  ProjectAccessList,
} from "./types";

export interface CreateClusterBindingArgs {
  roleName: BuiltinRole;
  subjects: AccessSubject[];
  name?: string;
}

export interface CreateProjectBindingArgs {
  project: string;
  roleName?: BuiltinRole;
  action?: AccessActionGrant;
  subjects: AccessSubject[];
  name?: string;
}

export interface DeleteProjectBindingArgs {
  project: string;
  name: string;
}

export interface CreateEnvironmentBindingArgs {
  project: string;
  env: string;
  roleName?: BuiltinRole;
  action?: AccessActionGrant;
  subjects: AccessSubject[];
  name?: string;
}

export interface DeleteEnvironmentBindingArgs {
  project: string;
  env: string;
  name: string;
}

const invalidateCluster = () => {
  queryClient.invalidateQueries({ queryKey: ["admin", "access", "cluster"] });
  queryClient.invalidateQueries({ queryKey: ["auth", "me"] });
};

const invalidateProject = (project: string) => {
  queryClient.invalidateQueries({ queryKey: ["projects", project, "access"] });
  queryClient.invalidateQueries({
    queryKey: ["projects", project, "capabilities"],
  });
};

export const listCluster = () =>
  queryOptions({
    queryKey: ["admin", "access", "cluster"] as const,
    queryFn: () => requestJSON<ClusterAccessList>("/admin/access/cluster"),
  });

export const createCluster = mutationOptions({
  mutationFn: (args: CreateClusterBindingArgs) =>
    requestJSON<AccessBinding>("/admin/access/cluster", {
      method: "POST",
      body: JSON.stringify(args),
    }),
  onSuccess: () => invalidateCluster(),
});

export const removeCluster = mutationOptions({
  mutationFn: (name: string) =>
    requestVoid(`/admin/access/cluster/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  onSuccess: () => invalidateCluster(),
});

export const listProject = (project: string) =>
  queryOptions({
    queryKey: ["projects", project, "access"] as const,
    queryFn: () =>
      requestJSON<ProjectAccessList>(
        `/projects/${encodeURIComponent(project)}/access`,
      ),
  });

export const createProject = mutationOptions({
  mutationFn: ({ project, ...body }: CreateProjectBindingArgs) =>
    requestJSON<AccessBinding>(
      `/projects/${encodeURIComponent(project)}/access`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  onSuccess: (_data, vars) => invalidateProject(vars.project),
});

export const removeProject = mutationOptions({
  mutationFn: ({ project, name }: DeleteProjectBindingArgs) =>
    requestVoid(
      `/projects/${encodeURIComponent(project)}/access/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    ),
  onSuccess: (_data, vars) => invalidateProject(vars.project),
});

export const createEnvironment = mutationOptions({
  mutationFn: ({ project, env, ...body }: CreateEnvironmentBindingArgs) =>
    requestJSON<AccessBinding>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/access`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  onSuccess: (_data, vars) => invalidateProject(vars.project),
});

export const removeEnvironment = mutationOptions({
  mutationFn: ({ project, env, name }: DeleteEnvironmentBindingArgs) =>
    requestVoid(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/access/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    ),
  onSuccess: (_data, vars) => invalidateProject(vars.project),
});
