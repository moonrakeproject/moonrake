import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { requestJSON, requestVoid } from "./client";
import { sealBatchPayload } from "./secrets";
import type {
  SecretKey,
  SecretStore,
  SecretStoreAccess,
  SecretStorePreviewResponse,
  SecretStoreProviderSummary,
} from "./types";

export interface CreateSecretStoreArgs {
  name: string;
  displayName?: string;
  provider: string;
  delivery?: string;
  writable?: boolean;
  access?: SecretStoreAccess;
  config?: Record<string, unknown>;
}

export interface UpdateSecretStoreArgs {
  store: string;
  displayName?: string;
  access?: SecretStoreAccess;
  writable?: boolean;
  config?: Record<string, unknown>;
}

export interface UpsertSecretStoreKeysArgs {
  store: string;
  values: Record<string, string>;
}

export interface DeleteSecretStoreKeyArgs {
  store: string;
  key: string;
}

export const providers = () =>
  queryOptions({
    queryKey: ["secret-stores", "providers"] as const,
    queryFn: () =>
      requestJSON<SecretStoreProviderSummary[]>("/secret-stores/providers"),
    staleTime: 60 * 1000,
  });

export const list = () =>
  queryOptions({
    queryKey: ["secret-stores"] as const,
    queryFn: () => requestJSON<SecretStore[]>("/secret-stores"),
  });

export const get = (store: string) =>
  queryOptions({
    queryKey: ["secret-stores", store] as const,
    queryFn: () =>
      requestJSON<SecretStore>(`/secret-stores/${encodeURIComponent(store)}`),
  });

export const create = mutationOptions({
  mutationFn: (args: CreateSecretStoreArgs) =>
    requestJSON<SecretStore>("/secret-stores", {
      method: "POST",
      body: JSON.stringify(args),
    }),
  onSuccess: () => {
    queryClient.invalidateQueries({ queryKey: ["secret-stores"] });
  },
});

export const update = mutationOptions({
  mutationFn: ({ store, ...body }: UpdateSecretStoreArgs) =>
    requestJSON<SecretStore>(`/secret-stores/${encodeURIComponent(store)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({ queryKey: ["secret-stores"] });
    queryClient.invalidateQueries({
      queryKey: ["secret-stores", vars.store],
    });
  },
});

export const remove = mutationOptions({
  mutationFn: (store: string) =>
    requestVoid(`/secret-stores/${encodeURIComponent(store)}`, {
      method: "DELETE",
    }),
  onSuccess: () => {
    queryClient.invalidateQueries({ queryKey: ["secret-stores"] });
  },
});

export const preview = mutationOptions({
  mutationFn: (access: SecretStoreAccess) =>
    requestJSON<SecretStorePreviewResponse>("/secret-stores/preview", {
      method: "POST",
      body: JSON.stringify(access),
    }),
});

export const listKeys = (store: string) =>
  queryOptions({
    queryKey: ["secret-stores", store, "keys"] as const,
    queryFn: () =>
      requestJSON<SecretKey[]>(
        `/secret-stores/${encodeURIComponent(store)}/keys`,
      ),
  });

export const upsertKeys = mutationOptions({
  mutationFn: async ({ store, values }: UpsertSecretStoreKeysArgs) => {
    const payload = await sealBatchPayload({ level: "store", store }, values);
    return requestJSON<SecretKey[]>(
      `/secret-stores/${encodeURIComponent(store)}/keys`,
      {
        method: "PUT",
        body: JSON.stringify(payload),
      },
    );
  },
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["secret-stores", vars.store, "keys"],
    });
    queryClient.invalidateQueries({ queryKey: ["secret-stores"] });
  },
});

export const removeKey = mutationOptions({
  mutationFn: ({ store, key }: DeleteSecretStoreKeyArgs) =>
    requestVoid(
      `/secret-stores/${encodeURIComponent(store)}/keys/${encodeURIComponent(key)}`,
      { method: "DELETE" },
    ),
  onSuccess: (_data, vars) => {
    queryClient.invalidateQueries({
      queryKey: ["secret-stores", vars.store, "keys"],
    });
    queryClient.invalidateQueries({ queryKey: ["secret-stores"] });
  },
});
