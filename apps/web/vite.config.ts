import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const nodeRequire = createRequire(import.meta.url);
const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

interface HostShimSpec {
  specifier: string;
  fileName: string;
  includeDefault: boolean;
  readExports: () => string[];
}

function readCjsExports(specifier: string): string[] {
  const mod: unknown = nodeRequire(specifier);
  if (typeof mod !== "object" || mod === null) {
    throw new Error(
      `Unable to read exports from CommonJS host module "${specifier}" for Moonrake plugin shims.`,
    );
  }
  return Object.keys(mod)
    .filter(
      (key) =>
        key !== "default" && key !== "__esModule" && VALID_IDENT_RE.test(key),
    )
    .sort();
}

function readEsmFileExports(filePath: string): string[] {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `Missing built workspace entry "${filePath}" required for Moonrake plugin host shims. Build @moonrake/ui and @moonrake/plugin before building apps/web.`,
    );
  }
  const source = fs.readFileSync(filePath, "utf8");
  const names = new Set<string>();

  const blockRe = /export\s*\{([^}]+)\}/g;
  for (const match of source.matchAll(blockRe)) {
    const body = match[1];
    if (!body) continue;
    for (const part of body.split(",")) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith("type ")) continue;
      const asParts = trimmed.split(/\s+as\s+/);
      const exported = (asParts[asParts.length - 1] ?? "").trim();
      if (exported && exported !== "default" && VALID_IDENT_RE.test(exported)) {
        names.add(exported);
      }
    }
  }

  const declRe =
    /export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  for (const match of source.matchAll(declRe)) {
    const name = match[1];
    if (name && name !== "default" && VALID_IDENT_RE.test(name)) {
      names.add(name);
    }
  }

  return Array.from(names).sort();
}

function resolveWorkspaceDist(pkg: string, entry: string): string {
  const fromNodeModules = path.resolve(
    import.meta.dirname,
    "node_modules",
    pkg,
    "dist",
    entry,
  );
  if (fs.existsSync(fromNodeModules)) return fromNodeModules;
  const shortName = pkg.replace(/^@moonrake\//, "");
  return path.resolve(
    import.meta.dirname,
    "../../packages",
    shortName,
    "dist",
    entry,
  );
}

const HOST_SHIMS: readonly HostShimSpec[] = [
  {
    specifier: "react",
    fileName: "plugin-shims/react.js",
    includeDefault: true,
    readExports: () => readCjsExports("react"),
  },
  {
    specifier: "react-dom",
    fileName: "plugin-shims/react-dom.js",
    includeDefault: true,
    readExports: () => readCjsExports("react-dom"),
  },
  {
    specifier: "react/jsx-runtime",
    fileName: "plugin-shims/react-jsx-runtime.js",
    includeDefault: true,
    readExports: () => readCjsExports("react/jsx-runtime"),
  },
  {
    specifier: "@moonrake/ui",
    fileName: "plugin-shims/moonrake-ui.js",
    includeDefault: false,
    readExports: () =>
      readEsmFileExports(resolveWorkspaceDist("@moonrake/ui", "index.js")),
  },
  {
    specifier: "@moonrake/plugin",
    fileName: "plugin-shims/moonrake-plugin.js",
    includeDefault: false,
    readExports: () =>
      readEsmFileExports(resolveWorkspaceDist("@moonrake/plugin", "index.js")),
  },
  {
    specifier: "@moonrake/plugin/react",
    fileName: "plugin-shims/moonrake-plugin-react.js",
    includeDefault: false,
    readExports: () =>
      readEsmFileExports(resolveWorkspaceDist("@moonrake/plugin", "react.js")),
  },
];

function renderShimModule(spec: HostShimSpec): string {
  const exports = spec.readExports();
  if (!spec.includeDefault && exports.length === 0) {
    throw new Error(
      `No named exports discovered for Moonrake plugin host shim "${spec.specifier}".`,
    );
  }
  const lines = [
    `const mod = globalThis.__MOONRAKE_HOST_MODULES__?.[${JSON.stringify(spec.specifier)}];`,
    `if (!mod) {`,
    `  throw new Error(${JSON.stringify(`Moonrake host module "${spec.specifier}" is not registered.`)});`,
    `}`,
  ];
  if (spec.includeDefault) {
    lines.push(`export default mod.default ?? mod;`);
  }
  if (exports.length > 0) {
    lines.push(`export const { ${exports.join(", ")} } = mod;`);
  }
  return `${lines.join("\n")}\n`;
}

function buildHostShimAssets(): Map<
  string,
  { contentType: string; source: string }
> {
  const assets = new Map<string, { contentType: string; source: string }>();
  const imports: Record<string, string> = {};

  for (const spec of HOST_SHIMS) {
    imports[spec.specifier] = `/${spec.fileName}`;
    assets.set(spec.fileName, {
      contentType: "text/javascript; charset=utf-8",
      source: renderShimModule(spec),
    });
  }

  assets.set("plugin-shims/importmap.json", {
    contentType: "application/json; charset=utf-8",
    source: `${JSON.stringify({ imports }, null, 2)}\n`,
  });

  return assets;
}

/**
 * Emits and serves static same-origin ES shim modules under `/plugin-shims/`
 * that bridge dynamically imported plugin UI bundles onto the host app's live
 * singleton copies of React, @moonrake/ui, and @moonrake/plugin without
 * violating `Content-Security-Policy: default-src 'self'`.
 */
function moonrakePluginHostShims(): Plugin {
  let cachedAssets: Map<string, { contentType: string; source: string }> | null =
    null;

  const getAssets = () => {
    if (!cachedAssets) {
      cachedAssets = buildHostShimAssets();
    }
    return cachedAssets;
  };

  const attachMiddleware = (
    middlewares: {
      use: (
        fn: (
          req: { url?: string },
          res: {
            statusCode: number;
            setHeader: (name: string, value: string) => void;
            end: (body: string) => void;
          },
          next: () => void,
        ) => void,
      ) => void;
    },
  ) => {
    middlewares.use((req, res, next) => {
      const rawUrl = req.url ?? "";
      const pathname = rawUrl.split("?")[0] ?? "";
      if (!pathname.startsWith("/plugin-shims/")) {
        next();
        return;
      }
      const key = pathname.slice(1);
      const asset = getAssets().get(key);
      if (!asset) {
        next();
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", asset.contentType);
      res.setHeader("Cache-Control", "no-cache");
      res.end(asset.source);
    });
  };

  return {
    name: "moonrake-plugin-host-shims",
    configureServer(server) {
      attachMiddleware(server.middlewares);
    },
    configurePreviewServer(server) {
      attachMiddleware(server.middlewares);
    },
    generateBundle() {
      for (const [fileName, asset] of getAssets()) {
        this.emitFile({
          type: "asset",
          fileName,
          source: asset.source,
        });
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), moonrakePluginHostShims()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  build: {
    rolldownOptions: {
      output: {
        manualChunks: (id) => {
          if (!id.includes("node_modules")) return;
          if (
            /[\\/]node_modules[\\/](react|react-dom|scheduler|react-router)[\\/]/.test(
              id,
            )
          ) {
            return "vendor-react";
          }
          if (id.includes("@tanstack/")) return "vendor-query";
          if (
            id.includes("react-aria") ||
            id.includes("@react-aria") ||
            id.includes("@react-stately")
          )
            return "vendor-aria";
          if (id.includes("@xyflow/")) return "vendor-xyflow";
          if (id.includes("/motion/") || id.includes("framer-motion"))
            return "vendor-motion";
          if (id.includes("react-hook-form")) {
            return "vendor-forms";
          }
        },
      },
    },
  },
  server: {
    host: true,
    port: 3000,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8080",
        changeOrigin: false,
      },
    },
  },
  preview: {
    host: true,
    port: 3000,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8080",
        changeOrigin: false,
      },
    },
  },
});
