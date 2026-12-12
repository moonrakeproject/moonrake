import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ApiError } from "./client.ts";
import { actionCommands } from "./commands/action.ts";
import { authCommands } from "./commands/auth.ts";
import { buildCommand } from "./commands/build.ts";
import { componentCommands } from "./commands/component.ts";
import { devCommand } from "./commands/dev.ts";
import { initCommand } from "./commands/init.ts";
import { migrateCommand } from "./commands/migrate.ts";
import { pluginCommands } from "./commands/plugin.ts";
import { serveCommand } from "./commands/serve.ts";
import { createTerminalPrompt } from "./prompt.ts";
import {
  type BrowserOpener,
  CliError,
  type CliRuntime,
  formatErrorMessage,
} from "./types.ts";

function readCliVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
    const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "version" in parsed &&
      typeof parsed.version === "string" &&
      parsed.version.length > 0
    ) {
      return parsed.version;
    }
  } catch {
    // Fall back to pre-release version if package.json cannot be read.
  }
  return "0.1.0-alpha.1";
}

export const CLI_VERSION = readCliVersion();

export interface RunCliArgs {
  argv: readonly string[];
  runtime?: Partial<CliRuntime>;
}

function defaultOpenBrowser(url: string): void {
  const platform = process.platform;
  const child =
    platform === "win32"
      ? spawn("cmd", ["/c", "start", "", url], {
          detached: true,
          stdio: "ignore",
        })
      : platform === "darwin"
        ? spawn("open", [url], { detached: true, stdio: "ignore" })
        : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
  child.on("error", () => {
    // Ignore browser launch failures; the URL is printed to stdout.
  });
  child.unref();
}

function createRuntime(overrides?: Partial<CliRuntime>): CliRuntime {
  const stdout = overrides?.stdout ?? process.stdout;
  const stderr = overrides?.stderr ?? process.stderr;
  const openBrowser: BrowserOpener =
    overrides?.openBrowser ?? defaultOpenBrowser;

  return {
    stdout,
    stderr,
    prompt: overrides?.prompt ?? createTerminalPrompt(stdout),
    openBrowser,
    env: overrides?.env ?? process.env,
    cwd: overrides?.cwd ?? process.cwd(),
    fetchFn: overrides?.fetchFn ?? fetch,
    signal: overrides?.signal,
    loginTimeoutMs: overrides?.loginTimeoutMs,
    pollIntervalMs: overrides?.pollIntervalMs,
  };
}

function printMainHelp(runtime: CliRuntime): void {
  runtime.stdout.write(
    [
      "Usage: moonrake [options] <command> [subcommand] [args]",
      "",
      "Auth & Context Commands:",
      "  login    Authenticate via browser PKCE flow (or --no-browser)",
      "  logout   Clear saved credentials for the active server",
      "  whoami   Display the authenticated user and active context",
      "  use      Set active default project and optional environment",
      "",
      "Management Commands:",
      "  plugin     Manage cluster plugins (list, install, update, remove)",
      "  component  Manage project components (list, create, config)",
      "  action     Run a unary or streaming plugin action on a component",
      "",
      "Plugin Authoring Commands:",
      "  init     Scaffold a new Moonrake plugin repository",
      "  migrate  Diff settings schemas and generate gojq (.jq) migrations",
      "  serve    Run the ConnectRPC backend server directly from a plugin definition",
      "  build    Validate, bundle, and package (or --push) an OCI 1.1 plugin artifact",
      "  dev      Run local UI + ConnectRPC backend over a dev tunnel",
      "",
      "Global Options:",
      "  --url <url>    Override active Moonrake server URL",
      "  -h, --help     Show help",
      "  -v, --version  Show CLI version",
      "",
    ].join("\n"),
  );
}

function extractLeadingOptions(argv: readonly string[]): {
  globalUrl?: string;
  showHelp: boolean;
  showVersion: boolean;
  command?: string;
  rest: string[];
} {
  let globalUrl: string | undefined;
  let showHelp = false;
  let showVersion = false;
  let index = 0;

  while (index < argv.length) {
    const token = argv[index];
    if (token === undefined) {
      break;
    }
    if (token === "-h" || token === "--help") {
      showHelp = true;
      index += 1;
      continue;
    }
    if (token === "-v" || token === "--version") {
      showVersion = true;
      index += 1;
      continue;
    }
    if (token === "--url" || token === "-u") {
      const value = argv[index + 1];
      if (!value) {
        throw new CliError('Flag "--url" requires a value.');
      }
      globalUrl = value;
      index += 2;
      continue;
    }
    if (token.startsWith("--url=")) {
      globalUrl = token.slice("--url=".length);
      index += 1;
      continue;
    }
    break;
  }

  return {
    globalUrl,
    showHelp,
    showVersion,
    command: argv[index],
    rest: argv.slice(index + 1),
  };
}

export async function runCli(args: RunCliArgs): Promise<number> {
  const runtime = createRuntime(args.runtime);

  try {
    const leading = extractLeadingOptions(args.argv);

    if (leading.showVersion && !leading.command) {
      runtime.stdout.write(`moonrake ${CLI_VERSION}\n`);
      return 0;
    }

    if (leading.showHelp || !leading.command || leading.command === "help") {
      printMainHelp(runtime);
      return 0;
    }

    switch (leading.command) {
      case "login":
        return await authCommands.login({
          argv: leading.rest,
          runtime,
          globalUrl: leading.globalUrl,
        });
      case "logout":
        return await authCommands.logout({
          argv: leading.rest,
          runtime,
          globalUrl: leading.globalUrl,
        });
      case "whoami":
        return await authCommands.whoami({
          argv: leading.rest,
          runtime,
          globalUrl: leading.globalUrl,
        });
      case "use":
        return await authCommands.use({
          argv: leading.rest,
          runtime,
          globalUrl: leading.globalUrl,
        });
      case "plugin":
      case "plugins":
        return await pluginCommands.dispatch({
          argv: leading.rest,
          runtime,
          globalUrl: leading.globalUrl,
        });
      case "component":
      case "components":
        return await componentCommands.dispatch({
          argv: leading.rest,
          runtime,
          globalUrl: leading.globalUrl,
        });
      case "action":
      case "actions":
        return await actionCommands.run({
          argv: leading.rest,
          runtime,
          globalUrl: leading.globalUrl,
        });
      case "init":
        return await initCommand.run({
          argv: leading.rest,
          runtime,
        });
      case "migrate":
        return await migrateCommand.run({
          argv: leading.rest,
          runtime,
        });
      case "serve":
        return await serveCommand.run({
          argv: leading.rest,
          runtime,
        });
      case "build":
        return await buildCommand.run({
          argv: leading.rest,
          runtime,
        });
      case "dev":
        return await devCommand.run({
          argv: leading.rest,
          runtime,
          globalUrl: leading.globalUrl,
        });
      default:
        throw new CliError(
          `Unknown command "${leading.command}". Run "moonrake --help" for usage.`,
        );
    }
  } catch (err) {
    if (err instanceof CliError) {
      runtime.stderr.write(`Error: ${err.message}\n`);
      return err.exitCode;
    }
    if (err instanceof ApiError) {
      runtime.stderr.write(`Error (${err.code}): ${err.message}\n`);
      return 1;
    }
    runtime.stderr.write(`Error: ${formatErrorMessage(err)}\n`);
    return 1;
  }
}
