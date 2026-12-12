#!/usr/bin/env node
import { existsSync } from "node:fs";
import * as http from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { AnyPluginDefinition } from "./define.js";
import { createPluginServer } from "./server.js";

const DEFAULT_ENTRY_CANDIDATES: readonly string[] = [
  "./dist/plugin.js",
  "./src/plugin.ts",
  "./plugin.ts",
];

function printHelp(): void {
  process.stdout.write(
    [
      "Usage: moonrake-serve [entry] [options]",
      "",
      "Start the ConnectRPC backend server for a Moonrake plugin.",
      "",
      "Options:",
      "  -e, --entry <path>    Plugin entry file (defaults to ./dist/plugin.js, ./src/plugin.ts, ./plugin.ts)",
      "  -p, --port <n>        Port to listen on (default: $PORT or 8080)",
      "  -H, --host <addr>     Host address to bind (default: $HOST or 0.0.0.0)",
      "  -t, --token <secret>  Plugin bearer token (default: $MOONRAKE_PLUGIN_TOKEN)",
      "  -h, --help            Show help",
      "",
    ].join("\n"),
  );
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid port "${raw}". Expected an integer between 0 and 65535.`,
    );
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new Error(
      `Invalid port "${raw}". Expected an integer between 0 and 65535.`,
    );
  }
  return num;
}

function resolveEntryPath(cwd: string, explicitEntry?: string): string {
  if (explicitEntry !== undefined && explicitEntry.trim().length > 0) {
    const resolved = resolve(cwd, explicitEntry);
    if (!existsSync(resolved)) {
      throw new Error(`Plugin entry file not found: "${resolved}".`);
    }
    return resolved;
  }

  for (const candidate of DEFAULT_ENTRY_CANDIDATES) {
    const resolved = resolve(cwd, candidate);
    if (existsSync(resolved)) {
      return resolved;
    }
  }

  throw new Error(
    `Could not find a plugin entry in "${cwd}". Checked: ${DEFAULT_ENTRY_CANDIDATES.join(", ")}.`,
  );
}

function isPluginDefinition(value: unknown): value is AnyPluginDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    "displayName" in value &&
    typeof value.displayName === "string" &&
    "version" in value &&
    typeof value.version === "string" &&
    value.version.length > 0 &&
    "components" in value &&
    typeof value.components === "object" &&
    value.components !== null &&
    "actions" in value &&
    typeof value.actions === "object" &&
    value.actions !== null &&
    "resolvedComponents" in value &&
    Array.isArray(value.resolvedComponents) &&
    "resolvedActions" in value &&
    Array.isArray(value.resolvedActions) &&
    "permissions" in value &&
    Array.isArray(value.permissions)
  );
}

function extractPluginExport(
  mod: unknown,
  entryPath: string,
): AnyPluginDefinition {
  if (typeof mod === "object" && mod !== null) {
    if ("default" in mod && isPluginDefinition(mod.default)) {
      return mod.default;
    }
    if ("plugin" in mod && isPluginDefinition(mod.plugin)) {
      return mod.plugin;
    }
  }
  throw new Error(
    `Plugin entry "${entryPath}" must export a valid PluginDefinition created with definePlugin(...) as its default or named "plugin" export.`,
  );
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      entry: { type: "string", short: "e" },
      port: { type: "string", short: "p" },
      host: { type: "string", short: "H" },
      token: { type: "string", short: "t" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    printHelp();
    return;
  }

  const cwd = process.cwd();
  const explicitEntry = values.entry ?? positionals[0];
  const resolvedEntry = resolveEntryPath(cwd, explicitEntry);

  const defaultPort = parsePort(process.env.PORT, 8080);
  const port = parsePort(values.port, defaultPort);
  const host = values.host ?? process.env.HOST ?? "0.0.0.0";
  const token = values.token ?? process.env.MOONRAKE_PLUGIN_TOKEN;

  const mod: unknown = await import(pathToFileURL(resolvedEntry).href);
  const plugin = extractPluginExport(mod, resolvedEntry);

  const pluginServer = createPluginServer({
    plugin,
    ...(token !== undefined ? { token } : {}),
  });

  const healthPayload = JSON.stringify({
    status: "ok",
    plugin: plugin.name,
    version: plugin.version,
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
    httpServer.listen(port, host, () => {
      httpServer.off("error", onError);
      resolveListen();
    });
  });

  const address = httpServer.address();
  if (address === null || typeof address === "string") {
    throw new Error("Failed to resolve bound server address.");
  }

  const boundHost =
    address.address === "::" || address.address === "0.0.0.0"
      ? host
      : address.address;
  const url = `http://${boundHost}:${address.port}`;
  process.stdout.write(
    `Plugin "${plugin.name}" v${plugin.version} listening on ${url}\n`,
  );

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    httpServer.close(() => {
      void pluginServer.close().catch(() => {
        // Ignore close errors during shutdown.
      });
    });
    httpServer.closeIdleConnections();
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

try {
  await main();
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`moonrake-serve: ${message}\n`);
  process.exitCode = 1;
}
