import { existsSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "./types.ts";

const NODE_BUILTINS: ReadonlySet<string> = new Set(
  builtinModules.flatMap((mod) =>
    mod.startsWith("node:")
      ? [mod, mod.slice("node:".length)]
      : [mod, `node:${mod}`],
  ),
);

const SERVER_ONLY_ENTRY_RE = /^plugin(?:\.[cm]?[jt]s)?$/i;
const SERVER_ONLY_DIR_RE = /^(?:actions|components)(?:\/|$)/i;

function normalizePosix(p: string): string {
  return p.replaceAll("\\", "/");
}

function createBackendIsolationRollupPlugin(
  panelsEntryPath: string,
): Record<string, unknown> {
  const srcDir = resolve(dirname(panelsEntryPath));

  return {
    name: "moonrake-backend-isolation-guard",
    resolveId(source: string, importer?: string): null {
      if (importer === undefined) {
        return null;
      }

      if (source.startsWith("node:") || NODE_BUILTINS.has(source)) {
        throw new Error(
          `UI bundle cannot import Node built-in "${source}" (imported from "${importer}"). Keep server-only code out of panels.`,
        );
      }

      if (source.startsWith(".")) {
        const cleanSource = source.split("?")[0]?.split("#")[0] ?? source;
        const cleanImporter = importer.split("?")[0]?.split("#")[0] ?? importer;
        const resolvedTarget = resolve(dirname(cleanImporter), cleanSource);
        const rel = normalizePosix(relative(srcDir, resolvedTarget));
        if (
          !rel.startsWith("../") &&
          (SERVER_ONLY_ENTRY_RE.test(rel) || SERVER_ONLY_DIR_RE.test(rel))
        ) {
          throw new Error(
            `UI bundle cannot import backend module "${source}" from "${importer}". Use "import type" for type-only references to keep backend code out of the browser bundle.`,
          );
        }
      }

      return null;
    },
  };
}

export const PLUGIN_UI_EXTERNALS: readonly string[] = [
  "react",
  "react-dom",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "@moonrake/ui",
  "@moonrake/plugin",
  "@moonrake/plugin/react",
];

export const PLUGIN_SHIM_PATHS: Readonly<Record<string, string>> = {
  react: "/plugin-shims/react.js",
  "react-dom": "/plugin-shims/react-dom.js",
  "react/jsx-runtime": "/plugin-shims/react-jsx-runtime.js",
  "react/jsx-dev-runtime": "/plugin-shims/react-jsx-runtime.js",
  "@moonrake/ui": "/plugin-shims/moonrake-ui.js",
  "@moonrake/plugin": "/plugin-shims/moonrake-plugin.js",
  "@moonrake/plugin/react": "/plugin-shims/moonrake-plugin-react.js",
};

export type ViteBuildFunction = (
  inlineConfig: Record<string, unknown>,
) => Promise<unknown>;

export interface CreatePluginUiRollupOptionsArgs {
  readonly panelsEntryPath: string;
}

function isViteBuildFn(value: unknown): value is ViteBuildFunction {
  return typeof value === "function";
}

export async function tryLoadViteBuild(
  pluginDir: string,
): Promise<ViteBuildFunction | undefined> {
  try {
    const req = createRequire(join(pluginDir, "package.json"));
    const viteEntry = req.resolve("vite");
    const mod: unknown = await import(pathToFileURL(viteEntry).href);
    if (isRecord(mod) && isViteBuildFn(mod["build"])) {
      return mod["build"];
    }
  } catch {
    // Fall through to parent directory lookup.
  }

  let cursor = resolve(pluginDir);
  while (true) {
    const candidate = join(cursor, "node_modules", "vite", "package.json");
    if (existsSync(candidate)) {
      try {
        const req = createRequire(candidate);
        const viteEntry = req.resolve("vite");
        const mod: unknown = await import(pathToFileURL(viteEntry).href);
        if (isRecord(mod) && isViteBuildFn(mod["build"])) {
          return mod["build"];
        }
      } catch {
        // Continue searching upward.
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  return undefined;
}

export function createPluginUiRollupOptions(
  args: CreatePluginUiRollupOptionsArgs,
): Record<string, unknown> {
  return {
    input: {
      entry: args.panelsEntryPath,
    },
    preserveEntrySignatures: "exports-only",
    external: [...PLUGIN_UI_EXTERNALS],
    plugins: [createBackendIsolationRollupPlugin(args.panelsEntryPath)],
    output: {
      format: "es",
      entryFileNames: "[name].js",
      chunkFileNames: "chunks/[name]-[hash].js",
      assetFileNames: "assets/[name]-[hash][extname]",
      paths: { ...PLUGIN_SHIM_PATHS },
    },
  };
}

export const viteLoader = {
  tryLoadViteBuild,
  createPluginUiRollupOptions,
};
