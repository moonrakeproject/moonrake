import {
  createRuntimeOutputRef,
  type ProvisionMetaArgs,
  type RuntimeAssetSource,
  type RuntimeOutputRef,
  type RuntimeProvisionSpec,
  type WorkloadSecretSpec,
} from "@moonrake/plugin";

export const KUBERNETES_RUNTIME = "kubernetes";

const SEMVER_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export interface K8sResourceRef {
  readonly apiVersion: string;
  readonly kind: string;
}

export interface K8sManifestsArgs extends ProvisionMetaArgs {
  readonly crds?: readonly K8sResourceRef[];
  readonly podSelector?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<Record<string, WorkloadSecretSpec>>;
}

export interface K8sHelmArgs extends ProvisionMetaArgs {
  readonly repo?: string;
  readonly version?: string;
  readonly releaseName?: string;
  readonly values?: Readonly<Record<string, unknown>>;
  readonly crds?: readonly K8sResourceRef[];
  readonly podSelector?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<Record<string, WorkloadSecretSpec>>;
}

export interface K8sSecretArgs {
  readonly description?: string;
  readonly sensitive?: boolean;
}

export interface K8sFieldArgs {
  readonly apiVersion: string;
  readonly kind: string;
  readonly name: string;
  readonly jsonPath: string;
  readonly description?: string;
  readonly sensitive?: boolean;
}

function normalizeRelativeAssetPath(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must be a non-empty relative path`);
  }
  const slashNorm = trimmed.replaceAll("\\", "/");
  if (slashNorm.startsWith("/") || /^[A-Za-z]:\//.test(slashNorm)) {
    throw new Error(`${label} "${raw}" must be a relative path`);
  }
  let stripped = slashNorm;
  while (stripped.startsWith("./")) {
    stripped = stripped.slice(2);
  }
  const segments = stripped.split("/").filter((s) => s.length > 0);
  if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
    throw new Error(
      `${label} "${raw}" must not traverse parent directories or be empty`,
    );
  }
  return segments.join("/");
}

function trimDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "-") {
    start += 1;
  }
  while (end > start && value[end - 1] === "-") {
    end -= 1;
  }
  return value.slice(start, end);
}

function sanitizeChartSlug(chart: string, version: string): string {
  const withoutScheme = chart.startsWith("oci://") ? chart.slice(6) : chart;
  const lastSegment =
    withoutScheme
      .split("/")
      .filter((s) => s.length > 0)
      .at(-1) ?? "chart";
  const slug = trimDashes(
    `${lastSegment}-${version}`.toLowerCase().replace(/[^a-z0-9._-]+/g, "-"),
  );
  return slug.length > 0 ? slug : "chart";
}

function assertValidCrds(crds: readonly K8sResourceRef[]): K8sResourceRef[] {
  return crds.map((ref, idx) => {
    const apiVersion = ref.apiVersion.trim();
    const kind = ref.kind.trim();
    if (apiVersion.length === 0 || kind.length === 0) {
      throw new Error(
        `crds[${idx}] must specify non-empty apiVersion and kind`,
      );
    }
    return { apiVersion, kind };
  });
}

function manifests(
  files: string | readonly string[],
  args: K8sManifestsArgs = {},
): RuntimeProvisionSpec {
  const fileList = typeof files === "string" ? [files] : [...files];
  if (fileList.length === 0) {
    throw new Error("k8s.manifests requires at least one YAML file path");
  }

  const assets: RuntimeAssetSource[] = [];
  const manifestDests: string[] = [];

  for (let i = 0; i < fileList.length; i++) {
    const rawPath = fileList[i];
    if (rawPath === undefined) {
      continue;
    }
    const normalized = normalizeRelativeAssetPath(
      rawPath,
      `k8s.manifests[${i}]`,
    );
    const dest = normalized.startsWith("manifests/")
      ? normalized
      : `manifests/${normalized}`;
    manifestDests.push(dest);
    assets.push({
      kind: "file",
      path: rawPath,
      dest,
    });
  }

  const requiredResources =
    args.crds !== undefined && args.crds.length > 0
      ? assertValidCrds(args.crds)
      : undefined;

  const config: Record<string, unknown> = {
    type: "manifests",
    manifests: manifestDests,
    ...(args.secrets !== undefined ? { secrets: args.secrets } : {}),
    ...(requiredResources !== undefined ? { requiredResources } : {}),
    ...(args.podSelector !== undefined
      ? { podSelector: args.podSelector }
      : {}),
  };

  return {
    ...(args.id !== undefined ? { id: args.id } : {}),
    ...(args.displayName !== undefined
      ? { displayName: args.displayName }
      : {}),
    ...(args.description !== undefined
      ? { description: args.description }
      : {}),
    ...(args.settings !== undefined ? { settings: args.settings } : {}),
    ...(args.outputs !== undefined ? { outputs: args.outputs } : {}),
    runtime: KUBERNETES_RUNTIME,
    config,
    assets,
  };
}

function helm(chart: string, args: K8sHelmArgs = {}): RuntimeProvisionSpec {
  const trimmedChart = chart.trim();
  if (trimmedChart.length === 0) {
    throw new Error("k8s.helm requires a non-empty chart path or reference");
  }

  const isOci = trimmedChart.startsWith("oci://");
  const isClassicRemote =
    args.repo !== undefined && args.repo.trim().length > 0;
  const isRemote = isOci || isClassicRemote;

  let dest: string;
  let asset: RuntimeAssetSource;

  if (isRemote) {
    const version = args.version?.trim() ?? "";
    if (version.length === 0 || version.toLowerCase() === "latest") {
      throw new Error(
        `k8s.helm("${trimmedChart}") requires an explicit pinned semver "version" for remote charts`,
      );
    }
    if (!SEMVER_RE.test(version)) {
      throw new Error(
        `k8s.helm("${trimmedChart}") version "${version}" must be a valid semantic version`,
      );
    }
    dest = `charts/${sanitizeChartSlug(trimmedChart, version)}`;
    asset = {
      kind: "helm-remote",
      chart: trimmedChart,
      ...(isClassicRemote && args.repo !== undefined
        ? { repo: args.repo.trim() }
        : {}),
      version,
      dest,
    };
  } else {
    const normalized = normalizeRelativeAssetPath(
      trimmedChart,
      "k8s.helm chart",
    );
    dest = normalized.startsWith("charts/")
      ? normalized
      : `charts/${normalized}`;
    asset = {
      kind: "dir",
      path: trimmedChart,
      dest,
    };
  }

  const requiredResources =
    args.crds !== undefined && args.crds.length > 0
      ? assertValidCrds(args.crds)
      : undefined;

  const helmConfig: Record<string, unknown> = {
    chart: dest,
    ...(args.releaseName !== undefined
      ? { releaseName: args.releaseName }
      : {}),
    ...(args.values !== undefined ? { values: args.values } : {}),
  };

  const config: Record<string, unknown> = {
    type: "helm",
    helm: helmConfig,
    ...(args.secrets !== undefined ? { secrets: args.secrets } : {}),
    ...(requiredResources !== undefined ? { requiredResources } : {}),
    ...(args.podSelector !== undefined
      ? { podSelector: args.podSelector }
      : {}),
  };

  return {
    ...(args.id !== undefined ? { id: args.id } : {}),
    ...(args.displayName !== undefined
      ? { displayName: args.displayName }
      : {}),
    ...(args.description !== undefined
      ? { description: args.description }
      : {}),
    ...(args.settings !== undefined ? { settings: args.settings } : {}),
    ...(args.outputs !== undefined ? { outputs: args.outputs } : {}),
    runtime: KUBERNETES_RUNTIME,
    config,
    assets: [asset],
  };
}

function secret(
  name: string,
  key: string,
  args: K8sSecretArgs = {},
): RuntimeOutputRef {
  if (name.trim().length === 0) {
    throw new Error("k8s.secret requires a non-empty Secret name template");
  }
  if (key.trim().length === 0) {
    throw new Error("k8s.secret requires a non-empty Secret key");
  }
  return createRuntimeOutputRef({
    runtime: KUBERNETES_RUNTIME,
    ref: {
      fromSecret: {
        name,
        key,
      },
    },
    ...(args.description !== undefined
      ? { description: args.description }
      : {}),
    sensitive: args.sensitive ?? true,
  });
}

function field(args: K8sFieldArgs): RuntimeOutputRef {
  if (args.apiVersion.trim().length === 0) {
    throw new Error("k8s.field requires a non-empty apiVersion");
  }
  if (args.kind.trim().length === 0) {
    throw new Error("k8s.field requires a non-empty kind");
  }
  if (args.name.trim().length === 0) {
    throw new Error("k8s.field requires a non-empty object name template");
  }
  if (args.jsonPath.trim().length === 0) {
    throw new Error("k8s.field requires a non-empty jsonPath");
  }
  return createRuntimeOutputRef({
    runtime: KUBERNETES_RUNTIME,
    ref: {
      fromObject: {
        apiVersion: args.apiVersion.trim(),
        kind: args.kind.trim(),
        name: args.name,
        jsonPath: args.jsonPath,
      },
    },
    ...(args.description !== undefined
      ? { description: args.description }
      : {}),
    ...(args.sensitive !== undefined ? { sensitive: args.sensitive } : {}),
  });
}

export const k8s = {
  manifests,
  helm,
  secret,
  field,
};
