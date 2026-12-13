import { type SpawnOptions, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import { ApiError } from "./client.ts";
import { authCommands } from "./commands/auth.ts";
import { pluginCommands } from "./commands/plugin.ts";
import { createTerminalPrompt } from "./prompt.ts";
import {
  type BrowserOpener,
  CliError,
  type CliRuntime,
  formatErrorMessage,
} from "./types.ts";
import { type CliUi, cliUi } from "./ui.ts";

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

export interface BuildBrowserOpenCommandArgs {
  url: string;
  platform?: NodeJS.Platform;
}

export interface BrowserOpenCommand {
  command: string;
  args: readonly string[];
  options: SpawnOptions;
}

export interface BrowserOpenChildProcess {
  on(event: "error", listener: (err: Error) => void): unknown;
  unref(): void;
}

export type BrowserOpenSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => BrowserOpenChildProcess;

export interface OpenBrowserArgs {
  url: string;
  platform?: NodeJS.Platform;
  spawnFn?: BrowserOpenSpawnFn;
}

function buildBrowserOpenCommand(
  args: BuildBrowserOpenCommandArgs,
): BrowserOpenCommand | undefined {
  let parsed: URL;
  try {
    parsed = new URL(args.url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  const safeUrl = parsed.href;
  const platform = args.platform ?? process.platform;
  if (platform === "win32") {
    return {
      command: "rundll32.exe",
      args: ["url.dll,FileProtocolHandler", safeUrl],
      options: {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      },
    };
  }
  if (platform === "darwin") {
    return {
      command: "open",
      args: [safeUrl],
      options: {
        detached: true,
        stdio: "ignore",
      },
    };
  }
  return {
    command: "xdg-open",
    args: [safeUrl],
    options: {
      detached: true,
      stdio: "ignore",
    },
  };
}

function openBrowser(args: OpenBrowserArgs): boolean {
  const spec = buildBrowserOpenCommand({
    url: args.url,
    platform: args.platform,
  });
  if (!spec) {
    return false;
  }
  const spawnFn = args.spawnFn ?? spawn;
  const child = spawnFn(spec.command, spec.args, spec.options);
  child.on("error", () => {
    // Ignore browser launch failures; the URL is printed to stdout.
  });
  child.unref();
  return true;
}

export const browserOpen = {
  buildCommand: buildBrowserOpenCommand,
  open: openBrowser,
};

function defaultOpenBrowser(url: string): void {
  browserOpen.open({ url });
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
    interactive: overrides?.interactive,
    color: overrides?.color,
  };
}

function configureCommandTree(
  cmd: Command,
  runtime: CliRuntime,
  ui: CliUi,
): void {
  const { pc } = ui;
  cmd.exitOverride();
  cmd.showSuggestionAfterError(true);
  cmd.configureOutput({
    writeOut: (str) => runtime.stdout.write(str),
    writeErr: (str) => runtime.stderr.write(str),
    outputError: (str, write) => write(pc.red(str)),
  });
  cmd.configureHelp({
    styleTitle: (str) => pc.bold(str),
    styleCommandText: (str) => pc.cyan(str),
    styleSubcommandText: (str) => pc.cyan(str),
    styleOptionText: (str) => pc.yellow(str),
    styleArgumentText: (str) => pc.magenta(str),
    styleDescriptionText: (str) => pc.dim(str),
  });

  for (const sub of cmd.commands) {
    configureCommandTree(sub, runtime, ui);
  }
}

export function createProgram(args: {
  runtime: CliRuntime;
  ui: CliUi;
}): Command {
  const { runtime, ui } = args;
  const { pc } = ui;

  const program = new Command();
  program
    .name("moonrake")
    .description("Moonrake CLI for authentication and plugin authoring")
    .enablePositionalOptions()
    .version(`moonrake ${CLI_VERSION}`, "-v, --version", "Show CLI version")
    .option("-u, --url <url>", "Override active Moonrake server URL")
    .addHelpText(
      "before",
      `${pc.bold(pc.cyan("moonrake"))} ${pc.dim(`v${CLI_VERSION}`)}\n`,
    );

  const getGlobalUrl = (): string | undefined => {
    const opts: Record<string, unknown> = program.opts();
    return typeof opts["url"] === "string" ? opts["url"] : undefined;
  };

  authCommands.register({ program, runtime, getGlobalUrl });
  pluginCommands.register({ program, runtime });
  configureCommandTree(program, runtime, ui);

  return program;
}

function normalizeHelpArgv(argv: readonly string[]): string[] {
  if (argv.length === 0) {
    return ["--help"];
  }
  if (argv.length === 1 && (argv[0] === "auth" || argv[0] === "plugin")) {
    return [argv[0], "--help"];
  }
  return [...argv];
}

export async function runCli(args: RunCliArgs): Promise<number> {
  const runtime = createRuntime(args.runtime);
  const ui = cliUi.create(runtime);
  const program = createProgram({ runtime, ui });

  try {
    await program.parseAsync(normalizeHelpArgv(args.argv), { from: "user" });
    return 0;
  } catch (err) {
    if (err instanceof CommanderError) {
      if (
        err.code === "commander.helpDisplayed" ||
        err.code === "commander.version"
      ) {
        return 0;
      }
      return err.exitCode || 1;
    }
    if (err instanceof CliError) {
      ui.error(err.message);
      return err.exitCode;
    }
    if (err instanceof ApiError) {
      ui.error(`(${err.code}) ${err.message}`);
      return 1;
    }
    ui.error(formatErrorMessage(err));
    return 1;
  }
}
