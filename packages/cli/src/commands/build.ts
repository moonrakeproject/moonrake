import {
  existsSync,
  mkdirSync,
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
  MEDIA_TYPE_BACKEND_CHART,
  MEDIA_TYPE_COMPONENT_CHART,
  MEDIA_TYPE_UI,
  type OciLayerBlob,
  ociPush,
} from "../oci_push.ts";
import { type LoadedPanelDefinition, pluginLoader } from "../plugin_loader.ts";
import { schemaSnapshot } from "../schema_snapshot.ts";
import { tar } from "../tar.ts";
import { CliError, type CliRuntime, isRecord } from "../types.ts";

export const PLUGIN_UI_EXTERNALS: readonly string[] = [
  "react",
  "react-dom",
  "react/jsx-runtime",
  "@moonrake/ui",
  "@moonrake/plugin",
  "@moonrake/plugin/react",
];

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
    return undefined;
  }
  return undefined;
}

interface BundledUiResult {
  panelEntrypoints: Map<string, string>;
  uiTarGz: Buffer;
}

async function bundleUiPanels(args: {
  pluginDir: string;
  panels: readonly LoadedPanelDefinition[];
  workDir: string;
}): Promise<BundledUiResult> {
  const panelEntrypoints = new Map<string, string>();
  const uiOutDir = join(args.workDir, "ui");
  rmSync(uiOutDir, { recursive: true, force: true });
  mkdirSync(uiOutDir, { recursive: true });

  const inputMap: Record<string, string> = {};
  for (const panel of args.panels) {
    const absEntry = resolve(args.pluginDir, panel.entrypoint);
    if (!existsSync(absEntry)) {
      throw new CliError(
        `Panel "${panel.id}" entrypoint not found: "${absEntry}".`,
      );
    }
    const outputKey = `panels/${panel.id}`;
    inputMap[outputKey] = absEntry;
    panelEntrypoints.set(panel.id, `${outputKey}.js`);
  }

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
          input: inputMap,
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
    // Fallback ESM packaging when Vite is not installed in the plugin directory.
    for (const panel of args.panels) {
      const absEntry = resolve(args.pluginDir, panel.entrypoint);
      const ext = extname(absEntry).toLowerCase();
      if (ext === ".tsx" || ext === ".jsx") {
        throw new CliError(
          `Panel "${panel.id}" uses "${panel.entrypoint}" (${ext}), which requires Vite to bundle. Run "npm install" to install Vite in "${args.pluginDir}".`,
        );
      }
      const targetRel =
        panelEntrypoints.get(panel.id) ?? `panels/${panel.id}.js`;
      const targetPath = join(uiOutDir, targetRel);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, readFileSync(absEntry));
    }
  }

  const uiTarGz = tar.packDirectoryToTarGz({ dir: uiOutDir });
  return { panelEntrypoints, uiTarGz };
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

function printHelp(runtime: CliRuntime): void {
  runtime.stdout.write(
    [
      "Usage: moonrake build [options]",
      "",
      "Validate schemas/migrations, bundle UI panels, package deterministic OCI 1.1 layers, and optionally push.",
      "",
      "Options:",
      "  --dir <path>         Plugin repository directory (defaults to cwd)",
      "  --out <dir>          Output directory for local artifact files (defaults to .moonrake/dist)",
      "  --push <oci-ref>     Push OCI 1.1 artifact to registry (e.g. ghcr.io/org/plugin:v1.0.0; :latest forbidden)",
      "  --username <user>    Registry username for --push",
      "  --password <pass>    Registry password/token for --push",
      "  --insecure           Allow plain HTTP registry connections for --push",
      "  -h, --help           Show help",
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
      push: { kind: "string" },
      username: { kind: "string" },
      password: { kind: "string" },
      insecure: { kind: "boolean" },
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
  const pushRef = parsed.strings["push"];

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

  // 2. Migration guard (strictly non-interactive).
  for (const ct of plugin.componentTypes) {
    const currentHash = schemaSnapshot.hashJsonSchema(ct.settingsSchema);
    const snapshot = schemaSnapshot.readSnapshot({
      pluginDir,
      componentType: ct.id,
    });
    if (
      !snapshot ||
      snapshot.hash !== currentHash ||
      snapshot.schemaVersion !== ct.schemaVersion
    ) {
      throw new CliError(
        `Schema for component type '${ct.id}' changed without a migration. Run 'moonrake migrate' and commit the generated migration.`,
      );
    }

    const chain = schemaSnapshot.verifyMigrationChain({
      pluginDir,
      componentType: ct.id,
      targetVersion: ct.schemaVersion,
    });
    if (!chain.valid) {
      throw new CliError(
        chain.error ??
          `Incomplete migration chain for component type '${ct.id}' up to v${ct.schemaVersion}.`,
      );
    }
  }

  mkdirSync(outDir, { recursive: true });

  const layers: OciLayerBlob[] = [];
  const layerFiles: {
    file: string;
    mediaType: string;
    digest: string;
    size: number;
    annotations?: Record<string, string>;
  }[] = [];

  // 3. Bundle UI panel entrypoints into ESM modules + ui.tar.gz.
  let panelEntrypoints: Map<string, string> | undefined;
  if (plugin.panels.length > 0) {
    const workDir = join(outDir, ".work");
    try {
      const bundled = await bundleUiPanels({
        pluginDir,
        panels: plugin.panels,
        workDir,
      });
      panelEntrypoints = bundled.panelEntrypoints;
      const uiTarPath = join(outDir, "ui.tar.gz");
      writeFileSync(uiTarPath, bundled.uiTarGz);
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
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  // 4. Package backend Helm chart layer if backend is configured.
  if (plugin.backend) {
    const backendTarGz = packHelmChart({
      pluginDir,
      chartRelPath: plugin.backend.chart,
      chartLabel: "plugin backend",
    });
    writeFileSync(join(outDir, "backend-chart.tar.gz"), backendTarGz);
    layers.push({
      mediaType: MEDIA_TYPE_BACKEND_CHART,
      data: backendTarGz,
    });
    layerFiles.push({
      file: "backend-chart.tar.gz",
      mediaType: MEDIA_TYPE_BACKEND_CHART,
      digest: ociPush.sha256Digest(backendTarGz),
      size: backendTarGz.length,
    });
  }

  // 5. Package per-component-type Helm charts (sorted deterministically).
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

  // 6. Build and serialize manifest.json + artifact.json.
  // Note: settings migrations execute inside the plugin backend via MigrateSettings ConnectRPC,
  // so no migrations.tar.gz OCI layer is emitted.
  const builtManifest = pluginLoader.buildPluginManifest({
    plugin,
    pluginApiVersion,
    panelEntrypoints,
  });
  const manifestBytes = Buffer.from(
    `${JSON.stringify(builtManifest, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(join(outDir, "manifest.json"), manifestBytes);

  const ociManifest = ociPush.buildOciImageManifest({
    configBytes: manifestBytes,
    layers,
  });

  const artifactSummary = {
    plugin: builtManifest.name,
    version: builtManifest.version,
    pluginApiVersion: builtManifest.pluginApiVersion,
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
    `Built plugin "${builtManifest.name}" v${builtManifest.version} (pluginApiVersion ${builtManifest.pluginApiVersion}) -> ${outDir}\n`,
  );
  for (const lf of layerFiles) {
    args.runtime.stdout.write(
      `  ${lf.file} (${lf.size} bytes, ${lf.digest.slice(0, 19)}...)\n`,
    );
  }

  // 7. Push OCI 1.1 artifact if --push was provided.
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
