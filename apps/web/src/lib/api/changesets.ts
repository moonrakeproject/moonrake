import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { requestJSON, requestVoid } from "./client";
import { sealSinglePayload } from "./secrets";
import type {
  Changeset,
  DeployChangeSelector,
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
  /** Raw secret value to be sealed client-side before sending to apps/server. */
  secretValue?: string;
  /** Pre-sealed ciphertext envelope (optional override if already sealed). */
  sealed?: string;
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
  changes?: DeployChangeSelector[];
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
  mutationFn: async ({
    project,
    env,
    kind,
    name,
    operation,
    patch,
    secretValue,
    sealed,
  }: StageChangeArgs) => {
    let secretPayload: { sealed?: string; value?: string } = {};
    if (sealed !== undefined) {
      secretPayload = { sealed };
    } else if (secretValue !== undefined && operation !== "delete") {
      if (kind === "secret") {
        secretPayload = await sealSinglePayload(
          { level: "environment", project, env },
          name,
          secretValue,
        );
      } else if (kind === "instanceSecret") {
        const sep = name.indexOf(":");
        if (sep > 0) {
          const instance = name.slice(0, sep);
          const key = name.slice(sep + 1);
          secretPayload = await sealSinglePayload(
            { level: "instance", project, env, instance },
            key,
            secretValue,
          );
        } else {
          secretPayload = { value: secretValue };
        }
      }
    }

    return requestJSON<Changeset>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/changeset/changes/${encodeURIComponent(kind)}/${encodeURIComponent(name)}`,
      {
        method: "PUT",
        body: JSON.stringify({
          operation,
          ...(patch !== undefined ? { patch } : {}),
          ...secretPayload,
        }),
      },
    );
  },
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
  mutationFn: ({ project, env, changes }: DeployChangesetArgs) =>
    requestJSON<DeployChangesetResponse>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/changeset/deploy`,
      changes
        ? { method: "POST", body: JSON.stringify({ changes }) }
        : { method: "POST" },
    ),
  onSuccess: (data, vars) => {
    if (!vars.changes || !data.remaining) {
      queryClient.setQueryData<Changeset>(
        changesetQueryKey(vars.project, vars.env),
        emptyChangeset(vars.project, vars.env),
      );
    }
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
