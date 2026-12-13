import type { Command } from "commander";
import type { CliRuntime } from "../types.ts";
import { buildCommand } from "./build.ts";
import { initCommand } from "./init.ts";
import { migrateCommand } from "./migrate.ts";
import { serveCommand } from "./serve.ts";

export interface RegisterPluginCommandsArgs {
  program: Command;
  runtime: CliRuntime;
}

function register(args: RegisterPluginCommandsArgs): void {
  const plugin = args.program
    .command("plugin")
    .description("Create, serve, migrate, and build Moonrake plugins");

  plugin
    .command("init [name]")
    .description("Scaffold a new Moonrake plugin repository")
    .option("-d, --dir <path>", "Target directory (defaults to ./<name>)")
    .action(async (name: string | undefined, opts: { dir?: string }) => {
      await initCommand.run({
        runtime: args.runtime,
        name,
        dir: opts.dir,
      });
    });

  plugin
    .command("serve [entry]")
    .description(
      "Run the ConnectRPC backend server directly from a plugin definition",
    )
    .option(
      "-e, --entry <path>",
      "Plugin entry file (defaults to dist/plugin.js, src/plugin.ts, or plugin.ts)",
    )
    .option("-d, --dir <path>", "Plugin repository directory (defaults to cwd)")
    .option("-p, --port <port>", "Port to listen on (default: $PORT or 8080)")
    .option(
      "-H, --host <addr>",
      "Host address to bind (default: $HOST or 0.0.0.0)",
    )
    .option(
      "-t, --token <secret>",
      "Plugin bearer token (default: $MOONRAKE_PLUGIN_TOKEN)",
    )
    .action(
      async (
        positionalEntry: string | undefined,
        opts: {
          entry?: string;
          dir?: string;
          port?: string;
          host?: string;
          token?: string;
        },
      ) => {
        await serveCommand.run({
          runtime: args.runtime,
          entry: opts.entry ?? positionalEntry,
          dir: opts.dir,
          port: opts.port,
          host: opts.host,
          token: opts.token,
        });
      },
    );

  plugin
    .command("migrate [name]")
    .description("Diff settings schemas and generate gojq (.jq) migrations")
    .option("-d, --dir <path>", "Plugin repository directory (defaults to cwd)")
    .option("-y, --yes", "Auto-confirm single rename pairs without prompting")
    .option(
      "--no-renames",
      "Treat removed + added properties as delete + add without prompting",
    )
    .option(
      "--non-interactive",
      "Fail instead of prompting on ambiguous schema changes",
    )
    .option(
      "--empty <type>",
      "Scaffold a custom empty .jq migration for <type> and bump schemaVersion",
    )
    .option("--name <slug>", "Custom slug for the generated migration tag")
    .action(
      async (
        positionalName: string | undefined,
        opts: {
          dir?: string;
          yes?: boolean;
          renames?: boolean;
          nonInteractive?: boolean;
          empty?: string;
          name?: string;
        },
      ) => {
        await migrateCommand.run({
          runtime: args.runtime,
          dir: opts.dir,
          yes: opts.yes === true,
          noRenames: opts.renames === false,
          nonInteractive: opts.nonInteractive === true,
          empty: opts.empty,
          name: opts.name ?? positionalName,
        });
      },
    );

  plugin
    .command("build")
    .description(
      "Validate, bundle, and package (or --push) an OCI 1.1 plugin artifact",
    )
    .option("-d, --dir <path>", "Plugin repository directory (defaults to cwd)")
    .option(
      "-o, --out <dir>",
      "Output directory for local artifact files (defaults to .moonrake/dist)",
    )
    .option(
      "--version <semver>",
      "Override manifest.version (e.g. from git tag in CI)",
    )
    .option(
      "--image <image-ref>",
      "Override manifest.backend.image for the plugin backend container",
    )
    .option(
      "--push <oci-ref>",
      "Push OCI 1.1 artifact to registry (:latest forbidden)",
    )
    .option("--username <user>", "Registry username for --push")
    .option("--password <pass>", "Registry password/token for --push")
    .option("--insecure", "Allow plain HTTP registry connections for --push")
    .option(
      "--skip-migration-check",
      "Skip checking schema drift against latest migration snapshots",
    )
    .action(
      async (opts: {
        dir?: string;
        out?: string;
        version?: string;
        image?: string;
        push?: string;
        username?: string;
        password?: string;
        insecure?: boolean;
        skipMigrationCheck?: boolean;
      }) => {
        await buildCommand.run({
          runtime: args.runtime,
          dir: opts.dir,
          out: opts.out,
          version: opts.version,
          image: opts.image,
          push: opts.push,
          username: opts.username,
          password: opts.password,
          insecure: opts.insecure === true,
          skipMigrationCheck: opts.skipMigrationCheck === true,
        });
      },
    );
}

export const pluginCommands = {
  register,
};
