import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  assertDns1035Label,
  type LoadedComponentTypeDefinition,
  type LoadedProvisionDefinition,
  type LoadedRuntimeAssetSource,
} from "./plugin_loader.ts";
import { tar } from "./tar.ts";
import {
  CliError,
  isRecord,
  type JsonObject,
  readString,
  readStringArray,
} from "./types.ts";

export interface DetectedK8sResource {
  apiVersion: string;
  kind: string;
}

export interface StagedRuntimeBundle {
  runtime: string;
  tarGz: Buffer;
}

export interface StageRuntimeBundlesArgs {
  pluginDir: string;
  workDir: string;
  componentTypes: readonly LoadedComponentTypeDefinition[];
  execHelmPull?: (args: { argv: readonly string[]; cwd: string }) => void;
}

export interface StageRuntimeBundlesResult {
  bundles: StagedRuntimeBundle[];
  detectedK8sResources: Map<string, DetectedK8sResource[]>;
}

const DEFAULT_ALLOWED_K8S_GVKS: ReadonlySet<string> = new Set([
  "v1/ConfigMap",
  "v1/Secret",
  "v1/Service",
  "v1/PersistentVolumeClaim",
  "apps/v1/Deployment",
  "apps/v1/StatefulSet",
  "batch/v1/Job",
  "batch/v1/CronJob",
  "policy/v1/PodDisruptionBudget",
  "networking.k8s.io/v1/NetworkPolicy",
  "networking.k8s.io/v1/Ingress",
  "autoscaling/v2/HorizontalPodAutoscaler",
  "gateway.networking.k8s.io/v1/HTTPRoute",
]);

function assertSafeRelativeDest(dest: string): string {
  const trimmed = dest.trim().replaceAll("\\", "/");
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("/") ||
    /^[A-Za-z]:\//.test(trimmed) ||
    trimmed.includes("\0")
  ) {
    throw new CliError(`Invalid runtime bundle asset destination "${dest}".`);
  }
  const segments = trimmed.split("/");
  if (segments.some((s) => s.length === 0 || s === "." || s === "..")) {
    throw new CliError(
      `Invalid runtime bundle asset destination "${dest}": must not traverse parent directories.`,
    );
  }
  return segments.join("/");
}

export interface PathOperations {
  isAbsolute: (path: string) => boolean;
  relative: (from: string, to: string) => string;
  resolve: (...paths: string[]) => string;
  sep: string;
}

export interface IsPathInsideDirArgs {
  rootDir: string;
  targetPath: string;
  pathOps?: PathOperations;
}

const defaultPathOps: PathOperations = {
  isAbsolute,
  relative,
  resolve,
  sep,
};

export function isPathInsideDir(args: IsPathInsideDirArgs): boolean {
  const pathOps = args.pathOps ?? defaultPathOps;
  const rel = pathOps.relative(args.rootDir, args.targetPath);
  return !(
    rel === ".." ||
    rel.startsWith(`..${pathOps.sep}`) ||
    pathOps.isAbsolute(rel) ||
    pathOps.resolve(args.rootDir, rel) !== args.targetPath
  );
}

function assertInsideDir(
  rootDir: string,
  candidatePath: string,
  label: string,
): void {
  const realRoot = realpathSync(rootDir);
  const realTarget = realpathSync(candidatePath);
  if (!isPathInsideDir({ rootDir: realRoot, targetPath: realTarget })) {
    throw new CliError(
      `${label} "${candidatePath}" escapes plugin directory "${rootDir}".`,
    );
  }
}

function copyFileSafe(
  srcPath: string,
  destPath: string,
  rootDir: string,
): void {
  if (!existsSync(srcPath)) {
    throw new CliError(`Runtime bundle asset file not found: "${srcPath}".`);
  }
  const st = lstatSync(srcPath);
  if (st.isSymbolicLink()) {
    throw new CliError(
      `Symlinks are not permitted in runtime bundles: "${srcPath}".`,
    );
  }
  if (!st.isFile()) {
    throw new CliError(
      `Expected regular file for runtime bundle asset: "${srcPath}".`,
    );
  }
  assertInsideDir(rootDir, srcPath, "Runtime bundle asset");
  mkdirSync(dirname(destPath), { recursive: true });
  writeFileSync(destPath, readFileSync(srcPath));
}

function copyDirSafe(srcDir: string, destDir: string, rootDir: string): void {
  if (!existsSync(srcDir)) {
    throw new CliError(
      `Runtime bundle asset directory not found: "${srcDir}".`,
    );
  }
  const st = lstatSync(srcDir);
  if (st.isSymbolicLink()) {
    throw new CliError(
      `Symlinks are not permitted in runtime bundles: "${srcDir}".`,
    );
  }
  if (!st.isDirectory()) {
    throw new CliError(
      `Expected directory for runtime bundle asset: "${srcDir}".`,
    );
  }
  assertInsideDir(rootDir, srcDir, "Runtime bundle asset");
  mkdirSync(destDir, { recursive: true });

  const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const childSrc = join(srcDir, entry.name);
    const childDest = join(destDir, entry.name);
    const childStat = lstatSync(childSrc);
    if (childStat.isSymbolicLink()) {
      throw new CliError(
        `Symlinks are not permitted in runtime bundles: "${childSrc}".`,
      );
    }
    if (childStat.isDirectory()) {
      copyDirSafe(childSrc, childDest, rootDir);
    } else if (childStat.isFile()) {
      copyFileSafe(childSrc, childDest, rootDir);
    }
  }
}

function defaultExecHelmPull(args: {
  argv: readonly string[];
  cwd: string;
}): void {
  try {
    execFileSync("helm", [...args.argv], {
      cwd: args.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  } catch (err) {
    const stderr =
      typeof err === "object" &&
      err !== null &&
      "stderr" in err &&
      typeof err.stderr === "string"
        ? err.stderr.trim()
        : "";
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliError(
      `Failed to vendor remote Helm chart with "helm ${args.argv.join(" ")}": ${stderr || msg}`,
    );
  }
}

export interface BuildHelmPullArgs {
  chart: string;
  version: string;
  repo?: string;
  untarDir: string;
  repoConfigPath: string;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function buildHelmPullArgs(args: BuildHelmPullArgs): string[] {
  const chart = args.chart.trim();
  const version = args.version.trim();
  const repo = args.repo?.trim();

  if (
    chart.length === 0 ||
    chart.startsWith("-") ||
    /\s/.test(chart) ||
    hasControlChar(args.chart)
  ) {
    throw new CliError(`Invalid remote Helm chart reference "${args.chart}".`);
  }

  if (
    version.length === 0 ||
    version.toLowerCase() === "latest" ||
    version.startsWith("-") ||
    /\s/.test(version) ||
    hasControlChar(args.version)
  ) {
    throw new CliError(
      `Remote Helm chart "${args.chart}" requires a pinned version (":latest" is forbidden).`,
    );
  }

  if (args.repo !== undefined && hasControlChar(args.repo)) {
    throw new CliError(`Invalid Helm repository URL "${args.repo}".`);
  }

  if (repo && repo.length > 0) {
    if (/\s/.test(repo)) {
      throw new CliError(`Invalid Helm repository URL "${args.repo}".`);
    }
    let parsedRepo: URL;
    try {
      parsedRepo = new URL(repo);
    } catch {
      throw new CliError(`Invalid Helm repository URL "${args.repo}".`);
    }
    if (parsedRepo.protocol !== "https:" && parsedRepo.protocol !== "http:") {
      throw new CliError(
        `Unsupported Helm repository URL protocol "${parsedRepo.protocol}".`,
      );
    }
  }

  const argv: string[] = ["pull"];
  if (repo && repo.length > 0) {
    argv.push("--repo", repo);
  }
  argv.push(
    "--version",
    version,
    "--untar",
    "--untardir",
    args.untarDir,
    "--repository-config",
    args.repoConfigPath,
    "--",
    chart,
  );
  return argv;
}

function vendorRemoteHelmChart(args: {
  asset: Extract<LoadedRuntimeAssetSource, { kind: "helm-remote" }>;
  destDir: string;
  tmpRoot: string;
  pluginDir: string;
  execHelmPull: (args: { argv: readonly string[]; cwd: string }) => void;
}): void {
  const { asset, destDir, tmpRoot, pluginDir, execHelmPull } = args;
  const repoConfigPath = join(tmpRoot, "repositories.yaml");
  const untarDir = join(tmpRoot, "unpacked");
  const argv = buildHelmPullArgs({
    chart: asset.chart,
    version: asset.version,
    ...(asset.repo !== undefined ? { repo: asset.repo } : {}),
    untarDir,
    repoConfigPath,
  });

  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(tmpRoot, { recursive: true });
  writeFileSync(repoConfigPath, "", "utf8");
  mkdirSync(untarDir, { recursive: true });

  execHelmPull({ argv, cwd: pluginDir });

  const entries = readdirSync(untarDir, { withFileTypes: true }).filter((e) =>
    e.isDirectory(),
  );
  if (entries.length !== 1 || !entries[0]) {
    throw new CliError(
      `Expected "helm pull --untar" for "${asset.chart}" to unpack a single chart directory, found ${entries.length}.`,
    );
  }
  const unpackedDir = join(untarDir, entries[0].name);
  if (existsSync(join(unpackedDir, "crds"))) {
    throw new CliError(
      `Helm chart "${asset.chart}" contains a "crds/" directory. CRDs are cluster-scoped and must be installed by a cluster administrator and declared via crds: [...].`,
    );
  }
  copyDirSafe(unpackedDir, destDir, untarDir);
}

/**
 * Statically scans Kubernetes YAML documents for top-level `apiVersion:` and
 * `kind:` headers and returns any non-default GVKs (CRDs / custom resources).
 * Template expressions in apiVersion/kind (containing `{{`) are skipped because
 * they cannot be statically resolved; authors should declare those explicitly
 * via `crds: [...]`.
 */
export function scanYamlForCustomResources(
  content: string,
): DetectedK8sResource[] {
  const found = new Map<string, DetectedK8sResource>();
  const docs = content.split(/^---\s*$/m);

  for (const doc of docs) {
    let apiVersion: string | undefined;
    let kind: string | undefined;

    for (const rawLine of doc.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) {
        continue;
      }
      // Only match unindented top-level fields so nested spec/template apiVersion/kind are ignored.
      if (rawLine.startsWith(" ") || rawLine.startsWith("\t")) {
        continue;
      }
      const apiMatch = /^apiVersion:\s*["']?([^"'\s#]+)["']?/.exec(rawLine);
      if (apiMatch?.[1] && !apiMatch[1].includes("{{")) {
        apiVersion = apiMatch[1].trim();
        continue;
      }
      const kindMatch = /^kind:\s*["']?([^"'\s#]+)["']?/.exec(rawLine);
      if (kindMatch?.[1] && !kindMatch[1].includes("{{")) {
        kind = kindMatch[1].trim();
      }
    }

    if (apiVersion && kind) {
      const key = `${apiVersion}/${kind}`;
      if (!DEFAULT_ALLOWED_K8S_GVKS.has(key)) {
        found.set(key, { apiVersion, kind });
      }
    }
  }

  return [...found.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, val]) => val);
}

function detectK8sResourcesForProvision(
  runtimeStageDir: string,
  prov: LoadedProvisionDefinition,
): DetectedK8sResource[] {
  if (!prov.config) {
    return [];
  }
  const type = readString(prov.config, "type");
  const yamlFiles: string[] = [];

  if (type === "manifests") {
    const manifests = readStringArray(prov.config, "manifests") ?? [];
    for (const rel of manifests) {
      const abs = join(runtimeStageDir, assertSafeRelativeDest(rel));
      if (existsSync(abs)) {
        yamlFiles.push(abs);
      }
    }
  } else if (type === "helm") {
    const helmObj = prov.config["helm"];
    if (isRecord(helmObj)) {
      const chartRel = readString(helmObj, "chart");
      if (chartRel) {
        const chartDir = join(
          runtimeStageDir,
          assertSafeRelativeDest(chartRel),
        );
        if (existsSync(join(chartDir, "crds"))) {
          throw new CliError(
            `Helm chart "${chartRel}" contains a "crds/" directory. CRDs are cluster-scoped and must be installed by a cluster administrator and declared via crds: [...].`,
          );
        }
      }
    }
    // Upstream Helm charts often include optional disabled templates (e.g. ServiceMonitor,
    // ServiceAccount, legacy Ingress) gated by .Values flags. Authors declare any CRDs
    // their Helm values actually enable via `crds: [...]`, and the operator guard still
    // fail-closed rejects any unapproved CRD rendered at reconcile time.
    return [];
  }

  const merged = new Map<string, DetectedK8sResource>();
  for (const file of yamlFiles) {
    const content = readFileSync(file, "utf8");
    for (const res of scanYamlForCustomResources(content)) {
      merged.set(`${res.apiVersion}/${res.kind}`, res);
    }
  }
  return [...merged.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, val]) => val);
}

export function provisionDetectionKey(
  componentTypeId: string,
  provisionIndex: number,
): string {
  return `${componentTypeId}:${provisionIndex}`;
}

export function stageRuntimeBundles(
  args: StageRuntimeBundlesArgs,
): StageRuntimeBundlesResult {
  const execHelmPull = args.execHelmPull ?? defaultExecHelmPull;
  const runtimesRoot = join(args.workDir, "runtimes");
  const helmTmpBase = join(args.workDir, "helm-tmp");
  rmSync(runtimesRoot, { recursive: true, force: true });
  rmSync(helmTmpBase, { recursive: true, force: true });

  const touchedRuntimes = new Set<string>();
  let helmCounter = 0;

  for (const ct of args.componentTypes) {
    if (!ct.provisions) {
      continue;
    }
    for (const prov of ct.provisions) {
      if (prov.runtime !== undefined) {
        assertDns1035Label(prov.runtime, "provision runtime");
      }
      if (!prov.runtime || !prov.assets || prov.assets.length === 0) {
        continue;
      }
      const runtimeStageDir = join(runtimesRoot, prov.runtime);
      mkdirSync(runtimeStageDir, { recursive: true });
      touchedRuntimes.add(prov.runtime);

      for (const asset of prov.assets) {
        const safeDest = assertSafeRelativeDest(asset.dest);
        const destPath = join(runtimeStageDir, safeDest);

        if (asset.kind === "file") {
          const srcPath = resolve(args.pluginDir, asset.path);
          copyFileSafe(srcPath, destPath, args.pluginDir);
        } else if (asset.kind === "dir") {
          const srcDir = resolve(args.pluginDir, asset.path);
          copyDirSafe(srcDir, destPath, args.pluginDir);
        } else if (asset.kind === "helm-remote") {
          helmCounter += 1;
          vendorRemoteHelmChart({
            asset,
            destDir: destPath,
            tmpRoot: join(helmTmpBase, `chart-${helmCounter}`),
            pluginDir: args.pluginDir,
            execHelmPull,
          });
        }
      }
    }
  }

  const detectedK8sResources = new Map<string, DetectedK8sResource[]>();
  const k8sStageDir = join(runtimesRoot, "kubernetes");
  if (touchedRuntimes.has("kubernetes")) {
    for (const ct of args.componentTypes) {
      if (!ct.provisions) {
        continue;
      }
      for (let i = 0; i < ct.provisions.length; i++) {
        const prov = ct.provisions[i];
        if (prov?.runtime !== "kubernetes") {
          continue;
        }
        const detected = detectK8sResourcesForProvision(k8sStageDir, prov);
        if (detected.length > 0) {
          detectedK8sResources.set(provisionDetectionKey(ct.id, i), detected);
        }
      }
    }
  }

  const bundles: StagedRuntimeBundle[] = [];
  for (const runtime of [...touchedRuntimes].sort()) {
    const dir = join(runtimesRoot, runtime);
    const tarGz = tar.packDirectoryToTarGz({ dir });
    bundles.push({ runtime, tarGz });
  }

  return {
    bundles,
    detectedK8sResources,
  };
}

export function mergeDetectedK8sResourcesIntoManifest(
  manifest: JsonObject,
  detectedK8sResources: ReadonlyMap<string, DetectedK8sResource[]>,
): JsonObject {
  if (detectedK8sResources.size === 0) {
    return manifest;
  }
  const rawCts = manifest["componentTypes"];
  if (!Array.isArray(rawCts)) {
    return manifest;
  }

  const nextCts = rawCts.map((ct) => {
    if (!isRecord(ct)) {
      return ct;
    }
    const ctId = readString(ct, "id");
    const rawProvs = ct["provisions"];
    if (!ctId || !Array.isArray(rawProvs)) {
      return ct;
    }

    let changed = false;
    const nextProvs = rawProvs.map((prov, idx) => {
      if (!isRecord(prov)) {
        return prov;
      }
      const detected = detectedK8sResources.get(
        provisionDetectionKey(ctId, idx),
      );
      if (!detected || detected.length === 0) {
        return prov;
      }
      const cfg = prov["config"];
      if (!isRecord(cfg)) {
        return prov;
      }

      const merged = new Map<string, DetectedK8sResource>();
      const existing = cfg["requiredResources"];
      if (Array.isArray(existing)) {
        for (const item of existing) {
          if (isRecord(item)) {
            const av = readString(item, "apiVersion");
            const k = readString(item, "kind");
            if (av && k) {
              merged.set(`${av}/${k}`, { apiVersion: av, kind: k });
            }
          }
        }
      }
      for (const item of detected) {
        merged.set(`${item.apiVersion}/${item.kind}`, item);
      }
      const sorted = [...merged.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, val]) => val);

      changed = true;
      return {
        ...prov,
        config: {
          ...cfg,
          requiredResources: sorted,
        },
      };
    });

    if (!changed) {
      return ct;
    }
    return {
      ...ct,
      provisions: nextProvs,
    };
  });

  return {
    ...manifest,
    componentTypes: nextCts,
  };
}

export const runtimeBundle = {
  buildHelmPullArgs,
  isPathInsideDir,
  scanYamlForCustomResources,
  stageRuntimeBundles,
  mergeDetectedK8sResourcesIntoManifest,
};
