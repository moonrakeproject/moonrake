import { resolve } from "node:path";
import { pluginLoader } from "../plugin_loader.ts";
import { CliError, type CliRuntime } from "../types.ts";
import { cliUi } from "../ui.ts";

export interface ServeCommandArgs {
  runtime: CliRuntime;
  entry?: string;
  dir?: string;
  port?: string;
  host?: string;
  token?: string;
}

export interface StartPluginBackendServerArgs {
  pluginDir: string;
  entryFile?: string;
  port: number;
  host: string;
  token?: string;
}

export interface RunningPluginBackendServer {
  readonly pluginName: string;
  readonly pluginVersion: string;
  readonly entryPath: string;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly close: () => Promise<void>;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliError(
      `Invalid port "${raw}". Expected an integer between 0 and 65535.`,
    );
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new CliError(
      `Invalid port "${raw}". Expected an integer between 0 and 65535.`,
    );
  }
  return num;
}

export async function startPluginBackendServer(
  args: StartPluginBackendServerArgs,
): Promise<RunningPluginBackendServer> {
  const pluginDir = resolve(args.pluginDir);
  const entryPath = pluginLoader.resolvePluginEntry(
    pluginDir,
    args.entryFile,
    true,
  );
  const loaded = await pluginLoader.loadPlugin({
    pluginDir,
    entryFile: entryPath,
  });

  if (!pluginLoader.isSdkPluginDefinition(loaded.rawPlugin)) {
    throw new CliError(
      `Plugin exported by "${entryPath}" must be created with definePlugin(...) from "@moonrake/plugin".`,
    );
  }

  const createPluginServer =
    await pluginLoader.loadCreatePluginServer(pluginDir);
  const pluginServer = createPluginServer({
    plugin: loaded.rawPlugin,
    ...(args.token !== undefined ? { token: args.token } : {}),
    pluginApiVersion: loaded.pluginApiVersion,
  });

  const addr = await pluginServer.listen(args.port, args.host);

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    await pluginServer.close();
  };

  return {
    pluginName: loaded.plugin.name,
    pluginVersion: loaded.plugin.version,
    entryPath: loaded.entryPath,
    host: addr.host,
    port: addr.port,
    url: addr.url,
    close,
  };
}

async function run(args: ServeCommandArgs): Promise<number> {
  const ui = cliUi.create(args.runtime);
  ui.intro("moonrake plugin serve");

  const pluginDir = args.dir
    ? resolve(args.runtime.cwd, args.dir)
    : resolve(args.runtime.cwd);
  const entryFile = args.entry;

  const envPortRaw = args.runtime.env["PORT"];
  const defaultPort = parsePort(envPortRaw, 8080);
  const port = parsePort(args.port, defaultPort);
  const host = args.host ?? args.runtime.env["HOST"] ?? "0.0.0.0";
  const token = args.token ?? args.runtime.env["MOONRAKE_PLUGIN_TOKEN"];

  const spin = ui.spinner();
  spin.start("Starting ConnectRPC plugin backend...");

  let server: RunningPluginBackendServer;
  try {
    server = await startPluginBackendServer({
      pluginDir,
      entryFile,
      port,
      host,
      token,
    });
    spin.stop("Plugin backend ready");
  } catch (err) {
    spin.error("Failed to start plugin backend");
    throw err;
  }

  ui.success(
    `Plugin "${server.pluginName}" v${server.pluginVersion} listening on ${ui.pc.cyan(server.url)}`,
  );
  if (ui.interactive) {
    ui.info(ui.pc.dim("Press Ctrl+C to stop."));
  }

  try {
    await new Promise<void>((resolveWait) => {
      const finish = (): void => {
        process.off("SIGINT", finish);
        process.off("SIGTERM", finish);
        args.runtime.signal?.removeEventListener("abort", finish);
        resolveWait();
      };
      if (args.runtime.signal?.aborted) {
        finish();
        return;
      }
      process.once("SIGINT", finish);
      process.once("SIGTERM", finish);
      args.runtime.signal?.addEventListener("abort", finish, { once: true });
    });
  } finally {
    await server.close();
  }

  return 0;
}

export const serveCommand = {
  run,
  startPluginBackendServer,
};
