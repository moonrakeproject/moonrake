import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { type SecretSealScope, secretSeal } from "../seal";
import { requestJSON, requestVoid } from "./client";
import type {
  SecretKey,
  SecretPublicKeyResponse,
  SharedSecretKey,
} from "./types";

export interface UpsertProjectSecretsArgs {
  project: string;
  values: Record<string, string>;
}

export interface DeleteProjectSecretKeyArgs {
  project: string;
  key: string;
}

export interface UpsertEnvSecretsArgs {
  project: string;
  env: string;
  values: Record<string, string>;
}

export interface DeleteEnvSecretKeyArgs {
  project: string;
  env: string;
  key: string;
}

export interface UpsertInstanceSecretsArgs {
  project: string;
  env: string;
  instance: string;
  values: Record<string, string>;
}

export interface DeleteInstanceSecretKeyArgs {
  project: string;
  env: string;
  instance: string;
  key: string;
}

export interface PublicKeyScopeArgs {
  project?: string;
  env?: string;
  instance?: string;
  store?: string;
}

function publicKeyQueryString(args: PublicKeyScopeArgs): string {
  const params = new URLSearchParams();
  if (args.store) params.set("store", args.store);
  if (args.project) params.set("project", args.project);
  if (args.env) params.set("env", args.env);
  if (args.instance) params.set("instance", args.instance);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export const publicKey = (args: PublicKeyScopeArgs = {}) =>
  queryOptions({
    queryKey: [
      "secrets",
      "public-key",
      args.store ?? "",
      args.project ?? "",
      args.env ?? "",
      args.instance ?? "",
    ] as const,
    queryFn: () =>
      requestJSON<SecretPublicKeyResponse>(
        `/secrets/public-key${publicKeyQueryString(args)}`,
      ),
    staleTime: 5 * 60 * 1000,
  });

/**
 * Seals a single secret value in the browser using the store's active public
 * key whenever Web Crypto and client-side sealing are available. Falls back to
 * `{ value }` only when running in a non-secure HTTP context or against a
 * non-sealing external store.
 */
export async function sealSinglePayload(
  scope: SecretSealScope,
  key: string,
  value: string,
): Promise<{ sealed: string } | { value: string }> {
  if (!secretSeal.isSupported()) {
    return { value };
  }
  const queryArgs: PublicKeyScopeArgs =
    scope.level === "store"
      ? { store: scope.store }
      : scope.level === "project"
        ? { project: scope.project, store: scope.store }
        : scope.level === "environment"
          ? { project: scope.project, env: scope.env, store: scope.store }
          : {
              project: scope.project,
              env: scope.env,
              instance: scope.instance,
              store: scope.store,
            };
  const resp = await queryClient.fetchQuery(publicKey(queryArgs));
  if (!resp.supported || !resp.key) {
    return { value };
  }
  const sealed = await secretSeal.sealValue({
    publicKey: resp.key,
    scope,
    key,
    value,
  });
  return { sealed };
}

/**
 * Seals a map of key -> value entries in the browser when supported.
 */
export async function sealBatchPayload(
  scope: SecretSealScope,
  values: Record<string, string>,
): Promise<
  { sealed: Record<string, string> } | { data: Record<string, string> }
> {
  if (!secretSeal.isSupported()) {
    return { data: values };
  }
  const queryArgs: PublicKeyScopeArgs =
    scope.level === "store"
      ? { store: scope.store }
      : scope.level === "project"
        ? { project: scope.project, store: scope.store }
        : scope.level === "environment"
          ? { project: scope.project, env: scope.env, store: scope.store }
          : {
              project: scope.project,
              env: scope.env,
              instance: scope.instance,
              store: scope.store,
            };
  const resp = await queryClient.fetchQuery(publicKey(queryArgs));
  if (!resp.supported || !resp.key) {
    return { data: values };
  }
  const sealed = await secretSeal.sealEntries({
    publicKey: resp.key,
    scope,
    values,
  });
  return { sealed };
}

// ─── Project-scoped secrets (direct save) ───────────────────────────

export const listProject = (project: string) =>
  queryOptions({
    queryKey: ["projects", project, "secrets"] as const,
    queryFn: () =>
      requestJSON<SecretKey[]>(
        `/projects/${encodeURIComponent(project)}/secrets`,
      ),
  });

export const upsertProject = mutationOptions({
  mutationFn: async ({ project, values }: UpsertProjectSecretsArgs) => {
    const payload = await sealBatchPayload(
      { level: "project", project },
      values,
    );
    return requestJSON<SecretKey[]>(
      `/projects/${encodeURIComponent(project)}/secrets`,
      {
        method: "PUT",
        body: JSON.stringify(payload),
      },
    );
  },
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "secrets"],
    });
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments"],
    });
  },
});

export const removeProjectKey = mutationOptions({
  mutationFn: ({ project, key }: DeleteProjectSecretKeyArgs) =>
    requestVoid(
      `/projects/${encodeURIComponent(project)}/secrets/${encodeURIComponent(key)}`,
      { method: "DELETE" },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "secrets"],
    });
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments"],
    });
  },
});

// ─── Environment-scoped secrets ─────────────────────────────────────

export const list = (project: string, env: string) =>
  queryOptions({
    queryKey: ["projects", project, "environments", env, "secrets"] as const,
    queryFn: () =>
      requestJSON<SecretKey[]>(
        `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/secrets`,
      ),
  });

export const listShared = (project: string, env: string) =>
  queryOptions({
    queryKey: [
      "projects",
      project,
      "environments",
      env,
      "shared-secrets",
    ] as const,
    queryFn: () =>
      requestJSON<SharedSecretKey[]>(
        `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/shared-secrets`,
      ),
  });

export const upsert = mutationOptions({
  mutationFn: async ({ project, env, values }: UpsertEnvSecretsArgs) => {
    const payload = await sealBatchPayload(
      { level: "environment", project, env },
      values,
    );
    return requestJSON<SecretKey[]>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/secrets`,
      {
        method: "PUT",
        body: JSON.stringify(payload),
      },
    );
  },
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments", vars.env, "secrets"],
    });
  },
});

export const remove = mutationOptions({
  mutationFn: ({ project, env, key }: DeleteEnvSecretKeyArgs) =>
    requestVoid(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/secrets/${encodeURIComponent(key)}`,
      { method: "DELETE" },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["projects", vars.project, "environments", vars.env, "secrets"],
    });
  },
});

// ─── Instance-scoped secrets ────────────────────────────────────────

export const listInstance = (project: string, env: string, instance: string) =>
  queryOptions({
    queryKey: [
      "projects",
      project,
      "environments",
      env,
      "instances",
      instance,
      "secrets",
    ] as const,
    queryFn: () =>
      requestJSON<SecretKey[]>(
        `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(instance)}/secrets`,
      ),
  });

export const upsertInstance = mutationOptions({
  mutationFn: async ({
    project,
    env,
    instance,
    values,
  }: UpsertInstanceSecretsArgs) => {
    const payload = await sealBatchPayload(
      { level: "instance", project, env, instance },
      values,
    );
    return requestJSON<SecretKey[]>(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(instance)}/secrets`,
      {
        method: "PUT",
        body: JSON.stringify(payload),
      },
    );
  },
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: [
        "projects",
        vars.project,
        "environments",
        vars.env,
        "instances",
        vars.instance,
        "secrets",
      ],
    });
  },
});

export const removeInstanceKey = mutationOptions({
  mutationFn: ({ project, env, instance, key }: DeleteInstanceSecretKeyArgs) =>
    requestVoid(
      `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/instances/${encodeURIComponent(instance)}/secrets/${encodeURIComponent(key)}`,
      { method: "DELETE" },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: [
        "projects",
        vars.project,
        "environments",
        vars.env,
        "instances",
        vars.instance,
        "secrets",
      ],
    });
  },
});
