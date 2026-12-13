import type {
  InstallPluginArgs,
  UpdatePluginArgs,
} from "../../lib/api/plugins";
import type {
  Plugin,
  PluginInspectResponse,
  PluginScope,
} from "../../lib/api/types";

export interface BuildPluginInstallArgs {
  ref: string;
  pullSecretName: string;
  scope: PluginScope;
  inspectResult: PluginInspectResponse;
}

export interface BuildPluginUpdateArgs extends BuildPluginInstallArgs {
  existingPlugin: Plugin;
}

function normalizeScope(scope: PluginScope): PluginScope {
  return scope.type === "Projects"
    ? { type: "Projects", projects: scope.projects ?? [] }
    : { type: "Cluster" };
}

function buildUpdateArgs(args: BuildPluginUpdateArgs): UpdatePluginArgs {
  const cleanSecret = args.pullSecretName.trim();
  const hadPullSecret = Boolean(args.existingPlugin.pullSecretRef?.name);
  const runtimePerms = args.inspectResult.declaredRuntimePermissions ?? {};

  return {
    name: args.existingPlugin.name,
    ref: args.ref.trim(),
    pullSecretRef: cleanSecret ? { name: cleanSecret } : undefined,
    clearPullSecret: hadPullSecret && !cleanSecret ? true : undefined,
    scope: normalizeScope(args.scope),
    approvedCapabilities: args.inspectResult.declaredCapabilities ?? [],
    approvedRuntimePermissions: runtimePerms,
  };
}

function buildInstallArgs(args: BuildPluginInstallArgs): InstallPluginArgs {
  const cleanSecret = args.pullSecretName.trim();
  const runtimePerms = args.inspectResult.declaredRuntimePermissions;
  const hasRuntimePerms =
    runtimePerms !== undefined && Object.keys(runtimePerms).length > 0;

  return {
    name: args.inspectResult.name,
    ref: args.ref.trim(),
    pullSecretRef: cleanSecret ? { name: cleanSecret } : undefined,
    scope: normalizeScope(args.scope),
    enabled: true,
    approvedCapabilities: args.inspectResult.declaredCapabilities ?? [],
    ...(hasRuntimePerms ? { approvedRuntimePermissions: runtimePerms } : {}),
  };
}

export const pluginPayload = {
  buildInstallArgs,
  buildUpdateArgs,
};
