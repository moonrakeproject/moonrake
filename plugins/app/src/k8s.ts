import { existsSync, readFileSync } from "node:fs";

const SERVICE_ACCOUNT_TOKEN_PATH =
  "/var/run/secrets/kubernetes.io/serviceaccount/token";

export interface K8sContainerSpec {
  readonly name: string;
  readonly image: string;
}

export interface K8sDeployment {
  readonly name: string;
  readonly namespace: string;
  readonly uid?: string;
  readonly revision: number;
  readonly desiredReplicas: number;
  readonly readyReplicas: number;
  readonly availableReplicas: number;
  readonly updatedReplicas: number;
  readonly image: string;
  readonly containerName: string;
  readonly containers: readonly K8sContainerSpec[];
  readonly matchLabels: Readonly<Record<string, string>>;
  readonly annotations: Readonly<Record<string, string>>;
  readonly conditions: readonly {
    readonly type: string;
    readonly status: string;
    readonly reason?: string;
    readonly message?: string;
  }[];
}

export interface K8sPodSummary {
  readonly name: string;
  readonly phase: string;
  readonly ready: boolean;
  readonly restarts: number;
  readonly image: string;
  readonly startedAt?: string;
}

export interface K8sReplicaSetSummary {
  readonly name: string;
  readonly revision: number;
  readonly image: string;
  readonly containers: readonly K8sContainerSpec[];
  readonly desiredReplicas: number;
  readonly readyReplicas: number;
  readonly createdAt: string;
}

export interface CreateK8sClientArgs {
  readonly baseUrl?: string;
  readonly token?: string;
  readonly fetchFn?: typeof fetch;
}

export interface GetDeploymentArgs {
  readonly namespace: string;
  readonly name: string;
  readonly signal?: AbortSignal;
}

export interface ListPodsArgs {
  readonly namespace: string;
  readonly labelSelector?: string;
  readonly signal?: AbortSignal;
}

export interface ListReplicaSetsArgs {
  readonly namespace: string;
  readonly labelSelector?: string;
  readonly signal?: AbortSignal;
}

export interface PatchDeploymentArgs {
  readonly namespace: string;
  readonly name: string;
  readonly patch: Record<string, unknown>;
  readonly contentType?:
    | "application/strategic-merge-patch+json"
    | "application/merge-patch+json";
  readonly signal?: AbortSignal;
}

export interface PatchInstanceArgs {
  readonly namespace: string;
  readonly name: string;
  readonly patch: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface K8sClient {
  readonly getDeployment: (args: GetDeploymentArgs) => Promise<K8sDeployment>;
  readonly listPods: (args: ListPodsArgs) => Promise<readonly K8sPodSummary[]>;
  readonly listReplicaSets: (
    args: ListReplicaSetsArgs,
  ) => Promise<readonly K8sReplicaSetSummary[]>;
  readonly patchDeployment: (
    args: PatchDeploymentArgs,
  ) => Promise<K8sDeployment>;
  readonly patchInstance: (args: PatchInstanceArgs) => Promise<void>;
}

export class K8sApiError extends Error {
  readonly status: number;
  readonly path: string;

  constructor(status: number, path: string, message: string) {
    super(`Kubernetes API ${status} (${path}): ${message}`);
    this.name = "K8sApiError";
    this.status = status;
    this.path = path;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === "string" ? val : "";
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = obj[key];
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function readNumber(
  obj: Record<string, unknown>,
  key: string,
  fallback = 0,
): number {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function readStringMap(
  obj: Record<string, unknown>,
  key: string,
): Record<string, string> {
  const raw = obj[key];
  if (!isRecord(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

function parseRevision(annotations: Readonly<Record<string, string>>): number {
  const raw = annotations["deployment.kubernetes.io/revision"];
  if (!raw) {
    return 0;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function parseContainers(rawTemplate: unknown): K8sContainerSpec[] {
  if (!isRecord(rawTemplate)) {
    return [];
  }
  const spec = rawTemplate["spec"];
  if (!isRecord(spec)) {
    return [];
  }
  const containers = spec["containers"];
  if (!Array.isArray(containers)) {
    return [];
  }
  const out: K8sContainerSpec[] = [];
  for (const item of containers) {
    if (!isRecord(item)) {
      continue;
    }
    const name = readString(item, "name");
    const image = readString(item, "image");
    if (name.length > 0 || image.length > 0) {
      out.push({ name, image });
    }
  }
  return out;
}

function parseDeployment(raw: unknown): K8sDeployment {
  if (!isRecord(raw)) {
    throw new Error("Invalid Deployment response from Kubernetes API");
  }
  const metadata = isRecord(raw["metadata"]) ? raw["metadata"] : {};
  const spec = isRecord(raw["spec"]) ? raw["spec"] : {};
  const status = isRecord(raw["status"]) ? raw["status"] : {};
  const selector = isRecord(spec["selector"]) ? spec["selector"] : {};
  const annotations = readStringMap(metadata, "annotations");
  const containers = parseContainers(spec["template"]);
  const primary = containers[0];

  const conditions: {
    type: string;
    status: string;
    reason?: string;
    message?: string;
  }[] = [];
  if (Array.isArray(status["conditions"])) {
    for (const item of status["conditions"]) {
      if (!isRecord(item)) {
        continue;
      }
      const type = readString(item, "type");
      const condStatus = readString(item, "status");
      if (type.length > 0) {
        conditions.push({
          type,
          status: condStatus,
          reason: readOptionalString(item, "reason"),
          message: readOptionalString(item, "message"),
        });
      }
    }
  }

  return {
    name: readString(metadata, "name"),
    namespace: readString(metadata, "namespace"),
    uid: readOptionalString(metadata, "uid"),
    revision: parseRevision(annotations),
    desiredReplicas: readNumber(spec, "replicas", 1),
    readyReplicas: readNumber(status, "readyReplicas", 0),
    availableReplicas: readNumber(status, "availableReplicas", 0),
    updatedReplicas: readNumber(status, "updatedReplicas", 0),
    image: primary?.image ?? "",
    containerName: primary?.name ?? "app",
    containers,
    matchLabels: readStringMap(selector, "matchLabels"),
    annotations,
    conditions,
  };
}

function parsePodList(raw: unknown): K8sPodSummary[] {
  if (!isRecord(raw) || !Array.isArray(raw["items"])) {
    return [];
  }
  const out: K8sPodSummary[] = [];
  for (const item of raw["items"]) {
    if (!isRecord(item)) {
      continue;
    }
    const metadata = isRecord(item["metadata"]) ? item["metadata"] : {};
    const spec = isRecord(item["spec"]) ? item["spec"] : {};
    const status = isRecord(item["status"]) ? item["status"] : {};
    const containerStatuses = Array.isArray(status["containerStatuses"])
      ? status["containerStatuses"]
      : [];

    let ready = false;
    let restarts = 0;
    if (containerStatuses.length > 0) {
      ready = true;
      for (const cs of containerStatuses) {
        if (!isRecord(cs)) {
          continue;
        }
        if (cs["ready"] !== true) {
          ready = false;
        }
        restarts += readNumber(cs, "restartCount", 0);
      }
    }

    let image = "";
    if (Array.isArray(spec["containers"])) {
      const first = spec["containers"][0];
      if (isRecord(first)) {
        image = readString(first, "image");
      }
    }

    out.push({
      name: readString(metadata, "name"),
      phase: readString(status, "phase") || "Unknown",
      ready,
      restarts,
      image,
      startedAt: readOptionalString(status, "startTime"),
    });
  }
  return out;
}

function parseReplicaSetList(raw: unknown): K8sReplicaSetSummary[] {
  if (!isRecord(raw) || !Array.isArray(raw["items"])) {
    return [];
  }
  const out: K8sReplicaSetSummary[] = [];
  for (const item of raw["items"]) {
    if (!isRecord(item)) {
      continue;
    }
    const metadata = isRecord(item["metadata"]) ? item["metadata"] : {};
    const spec = isRecord(item["spec"]) ? item["spec"] : {};
    const status = isRecord(item["status"]) ? item["status"] : {};
    const annotations = readStringMap(metadata, "annotations");
    const containers = parseContainers(spec["template"]);

    out.push({
      name: readString(metadata, "name"),
      revision: parseRevision(annotations),
      image: containers[0]?.image ?? "",
      containers,
      desiredReplicas: readNumber(spec, "replicas", 0),
      readyReplicas: readNumber(status, "readyReplicas", 0),
      createdAt: readString(metadata, "creationTimestamp"),
    });
  }
  return out.sort((a, b) => b.revision - a.revision);
}

function resolveBaseUrl(explicit?: string): string {
  if (explicit && explicit.trim().length > 0) {
    return explicit.replace(/\/+$/, "");
  }
  const envUrl = process.env["K8S_API_URL"];
  if (envUrl && envUrl.trim().length > 0) {
    return envUrl.replace(/\/+$/, "");
  }
  const host = process.env["KUBERNETES_SERVICE_HOST"];
  const port = process.env["KUBERNETES_SERVICE_PORT"] ?? "443";
  if (host && host.trim().length > 0) {
    const formattedHost = host.includes(":") ? `[${host}]` : host;
    return `https://${formattedHost}:${port}`;
  }
  return "http://127.0.0.1:8001";
}

function resolveToken(explicit?: string): string | undefined {
  if (explicit !== undefined) {
    return explicit.length > 0 ? explicit : undefined;
  }
  const envToken = process.env["K8S_BEARER_TOKEN"];
  if (envToken && envToken.length > 0) {
    return envToken;
  }
  if (existsSync(SERVICE_ACCOUNT_TOKEN_PATH)) {
    const fileToken = readFileSync(SERVICE_ACCOUNT_TOKEN_PATH, "utf8").trim();
    if (fileToken.length > 0) {
      return fileToken;
    }
  }
  return undefined;
}

function createClient(args: CreateK8sClientArgs = {}): K8sClient {
  const fetchFn = args.fetchFn ?? fetch;

  const requestJson = async (req: {
    method: "GET" | "PATCH";
    path: string;
    body?: Record<string, unknown>;
    contentType?: string;
    signal?: AbortSignal;
  }): Promise<unknown> => {
    const baseUrl = resolveBaseUrl(args.baseUrl);
    const token = resolveToken(args.token);
    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (token) {
      headers["authorization"] = `Bearer ${token}`;
    }
    if (req.body !== undefined) {
      headers["content-type"] =
        req.contentType ?? "application/merge-patch+json";
    }

    const response = await fetchFn(`${baseUrl}${req.path}`, {
      method: req.method,
      headers,
      body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
      signal: req.signal,
    });

    const text = await response.text();
    if (!response.ok) {
      let message = response.statusText;
      if (text.length > 0) {
        try {
          const parsed: unknown = JSON.parse(text);
          if (isRecord(parsed) && typeof parsed["message"] === "string") {
            message = parsed["message"];
          } else {
            message = text;
          }
        } catch {
          message = text;
        }
      }
      throw new K8sApiError(response.status, req.path, message);
    }

    if (text.trim().length === 0) {
      return {};
    }
    return JSON.parse(text);
  };

  return {
    async getDeployment(callArgs) {
      const ns = encodeURIComponent(callArgs.namespace);
      const name = encodeURIComponent(callArgs.name);
      const raw = await requestJson({
        method: "GET",
        path: `/apis/apps/v1/namespaces/${ns}/deployments/${name}`,
        signal: callArgs.signal,
      });
      return parseDeployment(raw);
    },

    async listPods(callArgs) {
      const ns = encodeURIComponent(callArgs.namespace);
      const query = callArgs.labelSelector
        ? `?labelSelector=${encodeURIComponent(callArgs.labelSelector)}`
        : "";
      const raw = await requestJson({
        method: "GET",
        path: `/api/v1/namespaces/${ns}/pods${query}`,
        signal: callArgs.signal,
      });
      return parsePodList(raw);
    },

    async listReplicaSets(callArgs) {
      const ns = encodeURIComponent(callArgs.namespace);
      const query = callArgs.labelSelector
        ? `?labelSelector=${encodeURIComponent(callArgs.labelSelector)}`
        : "";
      const raw = await requestJson({
        method: "GET",
        path: `/apis/apps/v1/namespaces/${ns}/replicasets${query}`,
        signal: callArgs.signal,
      });
      return parseReplicaSetList(raw);
    },

    async patchDeployment(callArgs) {
      const ns = encodeURIComponent(callArgs.namespace);
      const name = encodeURIComponent(callArgs.name);
      const raw = await requestJson({
        method: "PATCH",
        path: `/apis/apps/v1/namespaces/${ns}/deployments/${name}`,
        body: callArgs.patch,
        contentType:
          callArgs.contentType ?? "application/strategic-merge-patch+json",
        signal: callArgs.signal,
      });
      return parseDeployment(raw);
    },

    async patchInstance(callArgs) {
      const ns = encodeURIComponent(callArgs.namespace);
      const name = encodeURIComponent(callArgs.name);
      await requestJson({
        method: "PATCH",
        path: `/apis/moonrake.io/v1alpha1/namespaces/${ns}/instances/${name}`,
        body: callArgs.patch,
        contentType: "application/merge-patch+json",
        signal: callArgs.signal,
      });
    },
  };
}

let defaultClient: K8sClient = createClient();

function setDefaultClient(client: K8sClient): void {
  defaultClient = client;
}

function getDefaultClient(): K8sClient {
  return defaultClient;
}

function toLabelSelector(labels: Readonly<Record<string, string>>): string {
  return Object.entries(labels)
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
}

export const k8s = {
  createClient,
  setDefaultClient,
  getDefaultClient,
  toLabelSelector,
};
