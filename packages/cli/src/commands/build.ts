import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import {
  ANNOTATION_RUNTIME_NAME,
  MEDIA_TYPE_MIGRATIONS,
  MEDIA_TYPE_RUNTIME_BUNDLE,
  MEDIA_TYPE_UI,
  OCI_MANIFEST_MEDIA_TYPE,
  type OciLayerBlob,
  ociPush,
} from "../oci_push.ts";
import { type LoadedPanelDefinition, pluginLoader } from "../plugin_loader.ts";
import { type DetectedK8sResource, runtimeBundle } from "../runtime_bundle.ts";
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
import { cliUi } from "../ui.ts";
import {
  PLUGIN_SHIM_PATHS,
  PLUGIN_UI_EXTERNALS,
  viteLoader,
} from "../vite_loader.ts";

export { PLUGIN_SHIM_PATHS, PLUGIN_UI_EXTERNALS };

export const OCI_INDEX_MEDIA_TYPE = "application/vnd.oci.image.index.v1+json";

export interface BuildCommandArgs {
  runtime: CliRuntime;
  dir?: string;
  out?: string;
  version?: string;
  image?: string;
  push?: string;
  username?: string;
  password?: string;
  insecure?: boolean;
  skipMigrationCheck?: boolean;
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

  const viteBuild = await viteLoader.tryLoadViteBuild(args.pluginDir);
  if (viteBuild) {
    await viteBuild({
      root: args.pluginDir,
      configFile: false,
      logLevel: "silent",
      build: {
        outDir: uiOutDir,
        emptyOutDir: true,
        sourcemap: false,
        modulePreload: false,
        rollupOptions: viteLoader.createPluginUiRollupOptions({
          panelsEntryPath: args.panelsEntryPath,
        }),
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

async function run(args: BuildCommandArgs): Promise<number> {
  const ui = cliUi.create(args.runtime);
  ui.intro("moonrake plugin build");

  const pluginDir = args.dir
    ? resolve(args.runtime.cwd, args.dir)
    : resolve(args.runtime.cwd);
  const outDir = args.out
    ? resolve(args.runtime.cwd, args.out)
    : join(pluginDir, ".moonrake", "dist");
  const rawVersionOverride = args.version;
  const versionOverride = rawVersionOverride?.trim();
  if (rawVersionOverride !== undefined) {
    if (!versionOverride || versionOverride.length === 0) {
      throw new CliError("--version must be non-empty.");
    }
    pluginLoader.assertSemver(versionOverride, "--version");
  }
  const rawImageOverride = args.image;
  const imageOverride = rawImageOverride?.trim();
  if (
    rawImageOverride !== undefined &&
    (!imageOverride || imageOverride.length === 0)
  ) {
    throw new CliError("--image must be non-empty.");
  }
  const pushRef = args.push;
  const skipMigrationCheck = Boolean(args.skipMigrationCheck);

  if (pushRef !== undefined) {
    // Validate ref early before doing build work (rejects :latest immediately).
    ociPush.parseOciRef({
      ref: pushRef,
      insecure: Boolean(args.insecure),
    });
  }

  const spin = ui.spinner();
  spin.start("Loading plugin and validating schemas...");

  let loaded: Awaited<ReturnType<typeof pluginLoader.loadPlugin>>;
  let migrationValidation: ReturnType<
    typeof schemaSnapshot.validateMigrationJournal
  >;
  let loadedPanels: Awaited<ReturnType<typeof pluginLoader.loadPanels>>;
  let panels: LoadedPanelDefinition[];
  const layers: OciLayerBlob[] = [];
  const layerFiles: {
    file: string;
    mediaType: string;
    digest: string;
    size: number;
    annotations?: Record<string, string>;
  }[] = [];
  let uiEntry: string | undefined;
  let detectedK8sResources = new Map<string, DetectedK8sResource[]>();
  let resolvedVersion = "";
  let manifestBytes = Buffer.alloc(0);
  let ociAnnotations: Record<string, string> = {};

  try {
    // 1. Load plugin definition & automatically derive pluginApiVersion.
    loaded = await pluginLoader.loadPlugin({ pluginDir });
    const { plugin, pluginApiVersion } = loaded;

    // 2. Validate Moonrake UI hints on every component settingsSchema (and per-provision overrides).
    for (const ct of plugin.componentTypes) {
      pluginLoader.validateSettingsSchemaHints({
        componentType: ct.id,
        settingsSchema: ct.settingsSchema,
        rawSettings: ct.rawSettings,
      });
      for (const prov of ct.provisions ?? []) {
        if (prov.settingsSchema) {
          pluginLoader.validateSettingsSchemaHints({
            componentType: `${ct.id} (${prov.id ?? prov.runtime ?? "provider"})`,
            settingsSchema: prov.settingsSchema,
            rawSettings: prov.rawSettings,
          });
        }
      }
    }

    // 3. Validate Drizzle-style migrations journal, snapshots, and .jq scripts.
    spin.message("Validating migrations...");
    migrationValidation = schemaSnapshot.validateMigrationJournal({
      pluginDir,
      componentTypes: plugin.componentTypes,
      skipSnapshotCheck: skipMigrationCheck,
    });

    // 4. Detect & load src/panels.ts (single-entry lazy panels).
    loadedPanels = await pluginLoader.loadPanels({ pluginDir });
    panels = loadedPanels?.panels ?? [];

    mkdirSync(outDir, { recursive: true });
    const workDir = join(outDir, ".work");

    try {
      // 5. Bundle single-entry UI panels (src/panels.ts -> entry.js + chunks) into ui.tar.gz.
      if (loadedPanels && panels.length > 0) {
        spin.message("Bundling UI panels...");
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
        spin.message("Packing migrations...");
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

      // 6b. Stage & pack runtime-specific bundles (e.g. Kubernetes manifests & vendored Helm charts).
      spin.message("Staging runtime bundles...");
      const stagedRuntimes = runtimeBundle.stageRuntimeBundles({
        pluginDir,
        workDir,
        componentTypes: plugin.componentTypes,
      });
      detectedK8sResources = stagedRuntimes.detectedK8sResources;
      for (const bundle of stagedRuntimes.bundles) {
        pluginLoader.assertDns1035Label(bundle.runtime, "provision runtime");
        const fileName = `runtime-${bundle.runtime}.tar.gz`;
        const annotations = { [ANNOTATION_RUNTIME_NAME]: bundle.runtime };
        writeFileSync(join(outDir, fileName), bundle.tarGz);
        layers.push({
          mediaType: MEDIA_TYPE_RUNTIME_BUNDLE,
          data: bundle.tarGz,
          annotations,
        });
        layerFiles.push({
          file: fileName,
          mediaType: MEDIA_TYPE_RUNTIME_BUNDLE,
          digest: ociPush.sha256Digest(bundle.tarGz),
          size: bundle.tarGz.length,
          annotations,
        });
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }

    // 7. Serialize manifest.json + OCI 1.1 artifact layout + artifact.json.
    spin.message("Writing OCI 1.1 artifact layout...");
    resolvedVersion = versionOverride ?? plugin.version;
    const rawBuiltManifest = await pluginLoader.serializePluginManifest({
      plugin,
      pluginApiVersion,
      ...(versionOverride !== undefined ? { version: versionOverride } : {}),
      panels,
      ...(uiEntry !== undefined ? { uiEntry } : {}),
      schemaVersions: migrationValidation.schemaVersions,
      rawPlugin: loaded.rawPlugin,
      pluginDir,
    });
    const builtManifest = runtimeBundle.mergeDetectedK8sResourcesIntoManifest(
      rawBuiltManifest,
      detectedK8sResources,
    );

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
        `ghcr.io/moonrakeproject/${plugin.name}-backend:${resolvedVersion}`;
      const resolvedPort = existingPort ?? plugin.backend?.port ?? 8080;
      const resolvedHealthPath =
        existingHealthPath ?? plugin.backend?.healthPath ?? "/healthz";

      pluginLoader.assertPinnedImageRef(resolvedImage, "backend.image");
      pluginLoader.assertHealthPath(resolvedHealthPath, "backend.healthPath");

      finalManifest = {
        ...builtManifest,
        backend: {
          image: resolvedImage,
          port: resolvedPort,
          healthPath: resolvedHealthPath,
        },
      };
    }

    manifestBytes = Buffer.from(
      `${JSON.stringify(finalManifest, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(join(outDir, "manifest.json"), manifestBytes);

    ociAnnotations = {
      "org.opencontainers.image.version": resolvedVersion,
      ...(plugin.repository
        ? { "org.opencontainers.image.source": plugin.repository }
        : {}),
      ...(plugin.description
        ? { "org.opencontainers.image.description": plugin.description }
        : {}),
    };

    const ociManifest = ociPush.buildOciImageManifest({
      configBytes: manifestBytes,
      layers,
      annotations: ociAnnotations,
    });
    const ociManifestBytes = Buffer.from(JSON.stringify(ociManifest), "utf8");

    writeOciLayout({
      outDir,
      pluginVersion: resolvedVersion,
      configBytes: manifestBytes,
      layers,
      ociManifestBytes,
    });

    const artifactSummary = {
      plugin: plugin.name,
      version: resolvedVersion,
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

    spin.stop(
      `Built plugin "${plugin.name}" v${resolvedVersion} ${ui.pc.dim(`(pluginApiVersion ${pluginApiVersion})`)}`,
    );
  } catch (err) {
    spin.error("Build failed");
    throw err;
  }

  const { plugin, pluginApiVersion } = loaded;
  if (!ui.interactive) {
    args.runtime.stdout.write(
      `Built plugin "${plugin.name}" v${resolvedVersion} (pluginApiVersion ${pluginApiVersion}) -> ${outDir}\n`,
    );
    for (const lf of layerFiles) {
      args.runtime.stdout.write(
        `  ${lf.file} (${lf.size} bytes, ${lf.digest.slice(0, 19)}...)\n`,
      );
    }
  } else {
    const layerLines = [
      `${ui.pc.dim("Output:")} ${outDir}`,
      ...layerFiles.map(
        (lf) =>
          `${ui.pc.cyan(lf.file)} ${ui.pc.dim(`(${cliUi.formatBytes(lf.size)}, ${lf.digest.slice(0, 19)}...)`)}`,
      ),
    ];
    ui.note(layerLines.join("\n"), "Artifact layers");
  }

  // 10. Push OCI 1.1 artifact if --push was provided.
  if (pushRef !== undefined) {
    const pushSpin = ui.spinner();
    pushSpin.start(`Pushing ${pushRef}...`);
    try {
      const pushResult = await ociPush.pushArtifact({
        ref: pushRef,
        configBytes: manifestBytes,
        layers,
        annotations: ociAnnotations,
        username: args.username,
        password: args.password,
        insecure: Boolean(args.insecure),
        env: args.runtime.env,
        fetchFn: args.runtime.fetchFn,
      });
      pushSpin.stop(`Pushed ${pushResult.ref}`);
      if (!ui.interactive) {
        args.runtime.stdout.write(
          `Pushed ${pushResult.ref} (${pushResult.digest})\n`,
        );
      } else {
        ui.outro(
          `Pushed ${ui.pc.cyan(pushResult.ref)} ${ui.pc.dim(`(${pushResult.digest.slice(0, 19)}...)`)}`,
        );
      }
    } catch (err) {
      pushSpin.error("Push failed");
      throw err;
    }
  } else if (ui.interactive) {
    ui.outro(`Ready in ${ui.pc.cyan(outDir)}`);
  }

  return 0;
}

export const buildCommand = {
  run,
};
