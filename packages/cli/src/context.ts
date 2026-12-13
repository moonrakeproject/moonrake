import { createClient, type MoonrakeClient } from "./client.ts";
import { configStore } from "./config.ts";
import {
  type CliConfig,
  CliError,
  type CliRuntime,
  type ServerConfig,
} from "./types.ts";

export interface ResolveClientArgs {
  runtime: CliRuntime;
  serverUrl?: string;
  requireAuth?: boolean;
}

export interface ResolvedClientContext {
  config: CliConfig;
  server: ServerConfig;
  client: MoonrakeClient;
}

export function resolveClientContext(
  args: ResolveClientArgs,
): ResolvedClientContext {
  const config = configStore.load({ env: args.runtime.env });
  const envUrl = args.runtime.env["MOONRAKE_URL"]?.trim();
  const explicitUrl =
    args.serverUrl ?? (envUrl && envUrl.length > 0 ? envUrl : undefined);
  const server = configStore.getActiveServer(config, explicitUrl);

  if (!server) {
    throw new CliError(
      'Not logged in to any Moonrake server. Run "moonrake auth login --url <url>" first.',
    );
  }

  if (args.requireAuth !== false && !server.auth?.accessToken) {
    throw new CliError(
      `Not authenticated for ${server.url}. Run "moonrake auth login --url ${server.url}" first.`,
    );
  }

  const client = createClient({
    serverUrl: server.url,
    auth: server.auth,
    fetchFn: args.runtime.fetchFn,
    onTokenRefresh: (refreshedAuth) => {
      const latest = configStore.load({ env: args.runtime.env });
      const updated = configStore.setServerAuth({
        config: latest,
        serverUrl: server.url,
        auth: refreshedAuth,
        setCurrent: false,
      });
      configStore.save({ config: updated, env: args.runtime.env });
    },
  });

  return { config, server, client };
}
