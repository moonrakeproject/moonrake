import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { requestJSON, requestVoid } from "./client";
import type {
  Changeset,
  DeployChangesetResponse,
  StagedChangeKind,
  StagedChangeOp,
} from "./types";

export interface StageChangeArgs {
  project: string;
  env: string;
  kind: StagedChangeKind;
  name: string;
  operation: StagedChangeOp;
  patch?: Record<string, unknown>;
  secretData?: Record<string, string>;
}

export interface DiscardChangeArgs {
  project: string;
  env: string;
  kind: StagedChangeKind;
  name: string;
}

export interface DiscardChangesetArgs {
  project: string;
  env: string;
}

export interface DeployChangesetArgs {
  project: string;
  env: string;
}

function changesetQueryKey(project: string, env: string): readonly string[] {
  return ["projects", project, "environments", env, "changeset"];
}

function emptyChangeset(project: string, env: string): Changeset {
  return {
    name: "pending",
    project,
    environment: env,
    changes: [],
  };
}

function invalidateProjectEnvResources(project: string, env: string) {
  queryClient.invalidateQueries({
    queryKey: changesetQueryKey(project, env),
  });
  queryClient.invalidateQueries({
    queryKey: ["projects", project, "components"],
  });
  queryClient.invalidateQueries({
    queryKey: ["projects", project, "environments", env, "instances"],
  });
  queryClient.invalidateQueries({
    queryKey: ["projects", project, "environments"],
  });
  queryClient.invalidateQueries({
    queryKey: ["projects", project, "environments", env, "secrets"],
  });
}

export const get = (project: string, env: string) =>
  queryOptions({
    queryKey: changesetQueryKey(project, env),
    queryFn: () =>
      requestJSON<Changeset>(
        `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/changeset`,
      ),
  });

export const stage = mutationOptions({
  mutationFn: ({
    project,
    env,
    kind,
    name,
    operation,
    patch,
    secretData,
  }: StageChangeArgs) =>
    requestJSON<Changeset>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/changeset/changes/${encodeURIComponent(kind)}/${encodeURIComponent(name)}`,
      {
        method: "PUT",
        body: JSON.stringify({
          operation,
          ...(patch !== undefined ? { patch } : {}),
          ...(secretData !== undefined ? { secretData } : {}),
        }),
      },
    ),
  onSuccess: (data, vars) => {
    const key = changesetQueryKey(vars.project, vars.env);
    queryClient.setQueryData<Changeset>(key, data);
    queryClient.invalidateQueries({ queryKey: key });
  },
});

export const discardChange = mutationOptions({
  mutationFn: ({ project, env, kind, name }: DiscardChangeArgs) =>
    requestJSON<Changeset>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/changeset/changes/${encodeURIComponent(kind)}/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    ),
  onSuccess: (data, vars) => {
    const key = changesetQueryKey(vars.project, vars.env);
    queryClient.setQueryData<Changeset>(key, data);
    queryClient.invalidateQueries({ queryKey: key });
  },
});

export const discardAll = mutationOptions({
  mutationFn: ({ project, env }: DiscardChangesetArgs) =>
    requestVoid(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/changeset`,
      { method: "DELETE" },
    ),
  onSuccess: (_data, vars) => {
    const key = changesetQueryKey(vars.project, vars.env);
    queryClient.setQueryData<Changeset>(
      key,
      emptyChangeset(vars.project, vars.env),
    );
    queryClient.invalidateQueries({ queryKey: key });
  },
});

export const deploy = mutationOptions({
  mutationFn: ({ project, env }: DeployChangesetArgs) =>
    requestJSON<DeployChangesetResponse>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/changeset/deploy`,
      { method: "POST" },
    ),
  onSuccess: (_data, vars) => {
    queryClient.setQueryData<Changeset>(
      changesetQueryKey(vars.project, vars.env),
      emptyChangeset(vars.project, vars.env),
    );
    invalidateProjectEnvResources(vars.project, vars.env);
  },
  onError: (_err, vars) => {
    // Partial failure may have applied some items and removed them from the
    // changeset; refresh both the changeset and live resources.
    invalidateProjectEnvResources(vars.project, vars.env);
  },
});

export const changesets = {
  get,
  stage,
  discardChange,
  discardAll,
  deploy,
};
