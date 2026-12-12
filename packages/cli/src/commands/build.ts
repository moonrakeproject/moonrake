import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseCommandArgs } from "../args.ts";
import {
  ANNOTATION_COMPONENT_TYPE,
  MEDIA_TYPE_COMPONENT_CHART,
  MEDIA_TYPE_MIGRATIONS,
  MEDIA_TYPE_UI,
  OCI_MANIFEST_MEDIA_TYPE,
  type OciLayerBlob,
  ociPush,
} from "../oci_push.ts";
import { type LoadedPanelDefinition, pluginLoader } from "../plugin_loader.ts";
import { schemaSnapshot } from "../schema_snapshot.ts";
import { tar } from "../tar.ts";
import {
  CliError,
  type CliRuntime,
  isRecord,
  type JsonObject,
  readNumber,
  readString,
} from "../types.ts";

export const PLUGIN_UI_EXTERNALS: readonly string[] = [
  "react",
  "react-dom",
  "react/jsx-runtime",
  "@moonrake/ui",
  "@moonrake/plugin",
  "@moonrake/plugin/react",
];

export const OCI_INDEX_MEDIA_TYPE = "application/vnd.oci.image.index.v1+json";

export interface BuildCommandArgs {
  argv: readonly string[];
  runtime: CliRuntime;
}

type ViteBuildFunction = (
  inlineConfig: Record<string, unknown>,
) => Promise<unknown>;

function isViteBuildFn(value: unknown): value is ViteBuildFunction {
  return typeof value === "function";
}

async function tryLoadViteBuild(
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
        // Keep searching upward.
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

function copyJsPanelSiblings(srcPanelsDir: string, outPanelsDir: string): void {
  if (!existsSync(srcPanelsDir)) {
    return;
  }
  const entries = readdirSync(srcPanelsDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = join(srcPanelsDir, entry.name);
    const destPath = join(outPanelsDir, entry.name);
    if (entry.isDirectory()) {
      copyJsPanelSiblings(srcPath, destPath);
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      if (ext === ".js" || ext === ".mjs") {
        mkdirSync(dirname(destPath), { recursive: true });
        writeFileSync(destPath, readFileSync(srcPath));
      }
    }
  }
}

async function bundleUiEntry(args: {
  pluginDir: string;
  panelsEntryPath: string;
  workDir: string;
}): Promise<{ uiEntry: string; uiTarGz: Buffer }> {
  const uiOutDir = join(args.workDir, "ui");
  rmSync(uiOutDir, { recursive: true, force: true });
  mkdirSync(uiOutDir, { recursive: true });

  const viteBuild = await tryLoadViteBuild(args.pluginDir);
  if (viteBuild) {
    await viteBuild({
      root: args.pluginDir,
      configFile: false,
      logLevel: "silent",
      build: {
        outDir: uiOutDir,
        emptyOutDir: true,
        sourcemap: false,
        rollupOptions: {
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
          },
        },
      },
    });
  } else {
    const ext = extname(args.panelsEntryPath).toLowerCase();
    if (ext === ".ts" || ext === ".tsx" || ext === ".jsx") {
      throw new CliError(
        `Panels entry "${args.panelsEntryPath}" (${ext}) requires Vite to bundle. Run "npm install" to install Vite in "${args.pluginDir}".`,
      );
    }
    writeFileSync(
      join(uiOutDir, "entry.js"),
      readFileSync(args.panelsEntryPath),
    );
    copyJsPanelSiblings(
      join(dirname(args.panelsEntryPath), "panels"),
      join(uiOutDir, "panels"),
    );
  }

  const uiTarGz = tar.packDirectoryToTarGz({ dir: uiOutDir });
  return { uiEntry: "entry.js", uiTarGz };
}

function packHelmChart(args: {
  pluginDir: string;
  chartRelPath: string;
  chartLabel: string;
}): Buffer {
  const chartDir = resolve(args.pluginDir, args.chartRelPath);
  if (!existsSync(chartDir)) {
    throw new CliError(
      `Helm chart directory for ${args.chartLabel} not found: "${chartDir}".`,
    );
  }
  const chartYaml = join(chartDir, "Chart.yaml");
  if (!existsSync(chartYaml)) {
    throw new CliError(
      `Helm chart for ${args.chartLabel} is missing Chart.yaml in "${chartDir}".`,
    );
  }
  const chartName = basename(chartDir);
  return tar.packDirectoryToTarGz({ dir: chartDir, prefix: chartName });
}

function writeOciLayout(args: {
  outDir: string;
  pluginVersion: string;
  configBytes: Buffer;
  layers: readonly OciLayerBlob[];
  ociManifestBytes: Buffer;
}): void {
  const blobsDir = join(args.outDir, "blobs", "sha256");
  mkdirSync(blobsDir, { recursive: true });

  const writeBlob = (data: Buffer): { digest: string; size: number } => {
    const digest = ociPush.sha256Digest(data);
    const hex = digest.slice("sha256:".length);
    writeFileSync(join(blobsDir, hex), data);
    return { digest, size: data.length };
  };

  writeBlob(args.configBytes);
  for (const layer of args.layers) {
    writeBlob(layer.data);
  }
  const manifestBlob = writeBlob(args.ociManifestBytes);

  writeFileSync(
    join(args.outDir, "oci-layout"),
    `${JSON.stringify({ imageLayoutVersion: "1.0.0" }, null, 2)}\n`,
    "utf8",
  );

  const index = {
    schemaVersion: 2,
    mediaType: OCI_INDEX_MEDIA_TYPE,
    manifests: [
      {
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        digest: manifestBlob.digest,
        size: manifestBlob.size,
        annotations: {
          "org.opencontainers.image.ref.name": args.pluginVersion,
        },
      },
    ],
  };
  writeFileSync(
    join(args.outDir, "index.json"),
    `${JSON.stringify(index, null, 2)}\n`,
    "utf8",
  );
}

function printHelp(runtime: CliRuntime): void {
  runtime.stdout.write(
    [
      "Usage: moonrake build [options]",
      "",
      "Validate schemas/migrations, bundle single-entry lazy UI panels, package OCI 1.1 layers, and optionally push.",
      "",
      "Options:",
      "  --dir <path>             Plugin repository directory (defaults to cwd)",
      "  --out <dir>              Output directory for local artifact files (defaults to .moonrake/dist)",
      "  --image <image-ref>      Override manifest.backend.image for the plugin backend container",
      "  --push <oci-ref>         Push OCI 1.1 artifact to registry (e.g. ghcr.io/org/plugin:v1.0.0; :latest forbidden)",
      "  --username <user>        Registry username for --push",
      "  --password <pass>        Registry password/token for --push",
      "  --insecure               Allow plain HTTP registry connections for --push",
      "  --skip-migration-check   Skip checking schema drift against latest migration snapshots",
      "  -h, --help               Show help",
      "",
    ].join("\n"),
  );
}

async function run(args: BuildCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      dir: { kind: "string", short: "d" },
      out: { kind: "string", short: "o" },
      image: { kind: "string" },
      push: { kind: "string" },
      username: { kind: "string" },
      password: { kind: "string" },
      insecure: { kind: "boolean" },
      "skip-migration-check": { kind: "boolean" },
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
  const outDir = parsed.strings["out"]
    ? resolve(args.runtime.cwd, parsed.strings["out"])
    : join(pluginDir, ".moonrake", "dist");
  const rawImageOverride = parsed.strings["image"];
  const imageOverride = rawImageOverride?.trim();
  if (
    rawImageOverride !== undefined &&
    (!imageOverride || imageOverride.length === 0)
  ) {
    throw new CliError("--image must be non-empty.");
  }
  const pushRef = parsed.strings["push"];
  const skipMigrationCheck = Boolean(parsed.booleans["skip-migration-check"]);

  if (pushRef !== undefined) {
    // Validate ref early before doing build work (rejects :latest immediately).
    ociPush.parseOciRef({
      ref: pushRef,
      insecure: Boolean(parsed.booleans["insecure"]),
    });
  }

  // 1. Load plugin definition & automatically derive pluginApiVersion.
  const loaded = await pluginLoader.loadPlugin({ pluginDir });
  const { plugin, pluginApiVersion } = loaded;

  // 2. Validate Moonrake UI hints on every component settingsSchema.
  for (const ct of plugin.componentTypes) {
    pluginLoader.validateSettingsSchemaHints({
      componentType: ct.id,
      settingsSchema: ct.settingsSchema,
      rawSettings: ct.rawSettings,
    });
  }

  // 3. Validate Drizzle-style migrations journal, snapshots, and .jq scripts.
  const migrationValidation = schemaSnapshot.validateMigrationJournal({
    pluginDir,
    componentTypes: plugin.componentTypes,
    skipSnapshotCheck: skipMigrationCheck,
  });

  // 4. Detect & load src/panels.ts (single-entry lazy panels).
  const loadedPanels = await pluginLoader.loadPanels({ pluginDir });
  const panels: LoadedPanelDefinition[] = loadedPanels?.panels ?? [];

  mkdirSync(outDir, { recursive: true });

  const layers: OciLayerBlob[] = [];
  const layerFiles: {
    file: string;
    mediaType: string;
    digest: string;
    size: number;
    annotations?: Record<string, string>;
  }[] = [];

  const workDir = join(outDir, ".work");
  let uiEntry: string | undefined;

  try {
    // 5. Bundle single-entry UI panels (src/panels.ts -> entry.js + chunks) into ui.tar.gz.
    if (loadedPanels && panels.length > 0) {
      const bundled = await bundleUiEntry({
        pluginDir,
        panelsEntryPath: loadedPanels.entryPath,
        workDir,
      });
      uiEntry = bundled.uiEntry;
      writeFileSync(join(outDir, "ui.tar.gz"), bundled.uiTarGz);
      layers.push({
        mediaType: MEDIA_TYPE_UI,
        data: bundled.uiTarGz,
      });
      layerFiles.push({
        file: "ui.tar.gz",
        mediaType: MEDIA_TYPE_UI,
        digest: ociPush.sha256Digest(bundled.uiTarGz),
        size: bundled.uiTarGz.length,
      });
    }

    // 6. Pack migrations/ into migrations.tar.gz when present.
    if (migrationValidation.hasMigrationsDir) {
      const migrationsTarGz = tar.packDirectoryToTarGz({
        dir: schemaSnapshot.resolveMigrationsDir(pluginDir),
      });
      writeFileSync(join(outDir, "migrations.tar.gz"), migrationsTarGz);
      layers.push({
        mediaType: MEDIA_TYPE_MIGRATIONS,
        data: migrationsTarGz,
      });
      layerFiles.push({
        file: "migrations.tar.gz",
        mediaType: MEDIA_TYPE_MIGRATIONS,
        digest: ociPush.sha256Digest(migrationsTarGz),
        size: migrationsTarGz.length,
      });
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  // 7. Package per-component-type Helm charts (sorted deterministically).
  const sortedComponentTypes = [...plugin.componentTypes].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  for (const ct of sortedComponentTypes) {
    const chartTarGz = packHelmChart({
      pluginDir,
      chartRelPath: ct.chart,
      chartLabel: `component type "${ct.id}"`,
    });
    const fileName = `chart-${ct.id}.tar.gz`;
    writeFileSync(join(outDir, fileName), chartTarGz);
    const annotations = { [ANNOTATION_COMPONENT_TYPE]: ct.id };
    layers.push({
      mediaType: MEDIA_TYPE_COMPONENT_CHART,
      data: chartTarGz,
      annotations,
    });
    layerFiles.push({
      file: fileName,
      mediaType: MEDIA_TYPE_COMPONENT_CHART,
      digest: ociPush.sha256Digest(chartTarGz),
      size: chartTarGz.length,
      annotations,
    });
  }

  // 8. Serialize manifest.json + OCI 1.1 artifact layout + artifact.json.
  const builtManifest = await pluginLoader.serializePluginManifest({
    plugin,
    pluginApiVersion,
    panels,
    ...(uiEntry !== undefined ? { uiEntry } : {}),
    schemaVersions: migrationValidation.schemaVersions,
    rawPlugin: loaded.rawPlugin,
    pluginDir,
  });

  const needsBackend =
    plugin.actions.length > 0 ||
    plugin.backend !== undefined ||
    imageOverride !== undefined;

  let finalManifest: JsonObject = builtManifest;
  if (needsBackend) {
    const rawManifestBackend = builtManifest["backend"];
    const existingBackend = isRecord(rawManifestBackend)
      ? rawManifestBackend
      : undefined;
    const existingImage = existingBackend
      ? readString(existingBackend, "image")
      : undefined;
    const existingPort = existingBackend
      ? readNumber(existingBackend, "port")
      : undefined;
    const existingHealthPath = existingBackend
      ? readString(existingBackend, "healthPath")
      : undefined;

    const resolvedImage =
      imageOverride ??
      existingImage ??
      plugin.backend?.image ??
      `ghcr.io/moonrakeproject/${plugin.name}-backend:${plugin.version}`;
    const resolvedPort = existingPort ?? plugin.backend?.port ?? 8080;
    const resolvedHealthPath =
      existingHealthPath ?? plugin.backend?.healthPath ?? "/healthz";

    finalManifest = {
      ...builtManifest,
      backend: {
        image: resolvedImage,
        port: resolvedPort,
        healthPath: resolvedHealthPath,
      },
    };
  }

  const manifestBytes = Buffer.from(
    `${JSON.stringify(finalManifest, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(join(outDir, "manifest.json"), manifestBytes);

  const ociManifest = ociPush.buildOciImageManifest({
    configBytes: manifestBytes,
    layers,
  });
  const ociManifestBytes = Buffer.from(JSON.stringify(ociManifest), "utf8");

  writeOciLayout({
    outDir,
    pluginVersion: plugin.version,
    configBytes: manifestBytes,
    layers,
    ociManifestBytes,
  });

  const artifactSummary = {
    plugin: plugin.name,
    version: plugin.version,
    pluginApiVersion,
    manifestFile: "manifest.json",
    ociManifest,
    layers: layerFiles,
  };
  writeFileSync(
    join(outDir, "artifact.json"),
    `${JSON.stringify(artifactSummary, null, 2)}\n`,
    "utf8",
  );

  args.runtime.stdout.write(
    `Built plugin "${plugin.name}" v${plugin.version} (pluginApiVersion ${pluginApiVersion}) -> ${outDir}\n`,
  );
  for (const lf of layerFiles) {
    args.runtime.stdout.write(
      `  ${lf.file} (${lf.size} bytes, ${lf.digest.slice(0, 19)}...)\n`,
    );
  }

  // 10. Push OCI 1.1 artifact if --push was provided.
  if (pushRef !== undefined) {
    const pushResult = await ociPush.pushArtifact({
      ref: pushRef,
      configBytes: manifestBytes,
      layers,
      username: parsed.strings["username"],
      password: parsed.strings["password"],
      insecure: Boolean(parsed.booleans["insecure"]),
      env: args.runtime.env,
      fetchFn: args.runtime.fetchFn,
    });
    args.runtime.stdout.write(
      `Pushed ${pushResult.ref} (${pushResult.digest})\n`,
    );
  }

  return 0;
}

export const buildCommand = {
  run,
};
