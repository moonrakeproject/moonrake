import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "./types.ts";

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
