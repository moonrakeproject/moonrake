import * as http from "node:http";
import { resolve } from "node:path";
import { parseCommandArgs } from "../args.ts";
import { pluginLoader } from "../plugin_loader.ts";
import { CliError, type CliRuntime } from "../types.ts";

export interface ServeCommandArgs {
  argv: readonly string[];
  runtime: CliRuntime;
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
  const num = Number.parseInt(raw, 10);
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

  const healthPayload = JSON.stringify({
    status: "ok",
    plugin: loaded.plugin.name,
    version: loaded.plugin.version,
  });

  const httpServer = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (
      pathname === "/healthz" &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      if (req.method === "HEAD") {
        res.end();
      } else {
        res.end(healthPayload);
      }
      return;
    }
    pluginServer.handler(req, res);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error): void => {
      rejectListen(err);
    };
    httpServer.once("error", onError);
    httpServer.listen(args.port, args.host, () => {
      httpServer.off("error", onError);
      resolveListen();
    });
  });

  const addr = httpServer.address();
  if (!addr || typeof addr === "string") {
    throw new CliError("Failed to resolve bound plugin server address.");
  }
  const boundHost =
    addr.address === "::" || addr.address === "0.0.0.0"
      ? args.host
      : addr.address;
  const url = `http://${boundHost}:${addr.port}`;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    await new Promise<void>((resolveClose) => {
      httpServer.close(() => resolveClose());
    });
    await pluginServer.close();
  };

  return {
    pluginName: loaded.plugin.name,
    pluginVersion: loaded.plugin.version,
    entryPath: loaded.entryPath,
    host: boundHost,
    port: addr.port,
    url,
    close,
  };
}

function printHelp(runtime: CliRuntime): void {
  runtime.stdout.write(
    [
      "Usage: moonrake serve [entry] [options]",
      "",
      "Start the ConnectRPC backend server for a Moonrake plugin directly from its plugin definition.",
      "",
      "Options:",
      "  --entry <path>    Plugin entry file (defaults to dist/plugin.js, src/plugin.ts, or plugin.ts)",
      "  --dir <path>      Plugin repository directory (defaults to cwd)",
      "  --port <n>        Port to listen on (default: $PORT or 8080)",
      "  --host <addr>     Host address to bind (default: $HOST or 0.0.0.0)",
      "  --token <secret>  Plugin bearer token (default: $MOONRAKE_PLUGIN_TOKEN)",
      "  -h, --help        Show help",
      "",
    ].join("\n"),
  );
}

async function run(args: ServeCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      entry: { kind: "string", short: "e" },
      dir: { kind: "string", short: "d" },
      port: { kind: "string", short: "p" },
      host: { kind: "string", short: "H" },
      token: { kind: "string", short: "t" },
      help: { kind: "boolean", short: "h" },
    },
  });

  if (parsed.booleans["help"]) {
    printHelp(args.runtime);
    return 0;
  }

  const pluginDir = parsed.strings["dir"]
    ? resolve(args.runtime.cwd, parsed.strings["dir"])
    : resolve(args.runtime.cwd);
  const entryFile = parsed.strings["entry"] ?? parsed.positionals[0];

  const envPortRaw = args.runtime.env["PORT"];
  const defaultPort = parsePort(envPortRaw, 8080);
  const port = parsePort(parsed.strings["port"], defaultPort);
  const host = parsed.strings["host"] ?? args.runtime.env["HOST"] ?? "0.0.0.0";
  const token =
    parsed.strings["token"] ?? args.runtime.env["MOONRAKE_PLUGIN_TOKEN"];

  const server = await startPluginBackendServer({
    pluginDir,
    entryFile,
    port,
    host,
    token,
  });

  args.runtime.stdout.write(
    `Plugin "${server.pluginName}" v${server.pluginVersion} listening on ${server.url}\n`,
  );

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
