import type { JsonSchemaObject } from "@moonrake/ui";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { requestJSON, requestVoid } from "./client";
import type {
  Plugin,
  PluginCapability,
  PluginDependentsResponse,
  PluginInspectResponse,
  PluginPullSecretRef,
  PluginScope,
} from "./types";

export interface InspectPluginArgs {
  ref: string;
  pullSecretRef?: PluginPullSecretRef;
  existingPlugin?: string;
}

export interface InstallPluginArgs {
  name?: string;
  ref: string;
  pullSecretRef?: PluginPullSecretRef;
  scope: PluginScope;
  enabled?: boolean;
  approvedCapabilities: PluginCapability[];
  approvedRuntimePermissions?: Record<string, string[]>;
}

export interface UpdatePluginArgs {
  name: string;
  ref?: string;
  pullSecretRef?: PluginPullSecretRef;
  clearPullSecret?: boolean;
  scope?: PluginScope;
  enabled?: boolean;
  approvedCapabilities?: PluginCapability[];
  approvedRuntimePermissions?: Record<string, string[]>;
}

export interface RemovePluginArgs {
  name: string;
  force?: boolean;
}

type PluginListPayload = Plugin[] | { plugins: Plugin[] };

function isPluginListWrapper(
  payload: PluginListPayload,
): payload is { plugins: Plugin[] } {
  return !Array.isArray(payload) && Array.isArray(payload.plugins);
}

function normalizePluginList(payload: PluginListPayload): Plugin[] {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (isPluginListWrapper(payload)) {
    return payload.plugins;
  }
  return [];
}

const invalidatePlugins = (name?: string) => {
  queryClient.invalidateQueries({ queryKey: ["plugins"] });
  if (name) {
    queryClient.invalidateQueries({ queryKey: ["plugins", name] });
  }
};

export const list = (project?: string) =>
  queryOptions({
    queryKey: project ? ["plugins", { project }] : ["plugins"],
    queryFn: async () => {
      const query = project ? `?project=${encodeURIComponent(project)}` : "";
      const payload = await requestJSON<PluginListPayload>(`/plugins${query}`);
      return normalizePluginList(payload);
    },
  });

export const get = (name: string) =>
  queryOptions({
    queryKey: ["plugins", name],
    queryFn: () => requestJSON<Plugin>(`/plugins/${encodeURIComponent(name)}`),
  });

export const dependents = (name: string) =>
  queryOptions({
    queryKey: ["plugins", name, "dependents"],
    queryFn: () =>
      requestJSON<PluginDependentsResponse>(
        `/plugins/${encodeURIComponent(name)}/dependents`,
      ),
  });

export const schema = (
  plugin: string,
  componentType: string,
  provider?: string,
) =>
  queryOptions({
    queryKey: provider
      ? (["plugins", plugin, "schemas", componentType, provider] as const)
      : (["plugins", plugin, "schemas", componentType] as const),
    queryFn: () => {
      const qs = provider ? `?provider=${encodeURIComponent(provider)}` : "";
      return requestJSON<JsonSchemaObject>(
        `/plugins/${encodeURIComponent(plugin)}/schemas/${encodeURIComponent(componentType)}${qs}`,
      );
    },
  });

export const inspect = mutationOptions({
  mutationFn: (args: InspectPluginArgs) =>
    requestJSON<PluginInspectResponse>("/plugins/inspect", {
      method: "POST",
      body: JSON.stringify(args),
    }),
});

export const install = mutationOptions({
  mutationFn: (args: InstallPluginArgs) =>
    requestJSON<Plugin>("/plugins", {
      method: "POST",
      body: JSON.stringify(args),
    }),
  onSuccess: () => invalidatePlugins(),
});

export const update = mutationOptions({
  mutationFn: ({ name, ...body }: UpdatePluginArgs) =>
    requestJSON<Plugin>(`/plugins/${encodeURIComponent(name)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  onSuccess: (_data, vars) => invalidatePlugins(vars.name),
});

export const remove = mutationOptions({
  mutationFn: ({ name, force }: RemovePluginArgs) => {
    const query = force ? "?force=true" : "";
    return requestVoid(`/plugins/${encodeURIComponent(name)}${query}`, {
      method: "DELETE",
    });
  },
  onSuccess: (_data, vars) => invalidatePlugins(vars.name),
});
