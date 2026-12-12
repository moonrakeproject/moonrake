import {
  ApiException,
  AppsV1Api,
  type ConfigurationOptions,
  CoreV1Api,
  CustomObjectsApi,
  KubeConfig,
  Observable,
  type ObservableMiddleware,
  PatchStrategy,
  setHeaderOptions,
  type V1Deployment,
  type V1PodList,
  type V1ReplicaSetList,
} from "@kubernetes/client-node";
import { PluginError, type PluginErrorCode } from "@moonrake/plugin";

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
  readonly kubeConfig?: KubeConfig;
  readonly baseUrl?: string;
  readonly token?: string;
  readonly appsApi?: Pick<
    AppsV1Api,
    | "readNamespacedDeployment"
    | "listNamespacedReplicaSet"
    | "patchNamespacedDeployment"
  >;
  readonly coreApi?: Pick<CoreV1Api, "listNamespacedPod">;
  readonly customObjectsApi?: Pick<
    CustomObjectsApi,
    "patchNamespacedCustomObject"
  >;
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
    | typeof PatchStrategy.StrategicMergePatch
    | typeof PatchStrategy.MergePatch;
  readonly signal?: AbortSignal;
}

export interface PatchInstanceArgs {
  readonly namespace: string;
  readonly name: string;
  readonly patch: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface AppK8sClient {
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

export type AppK8sClientFactory = () => AppK8sClient;

interface BuildRequestOptionsArgs {
  readonly contentType?: string;
  readonly signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatTimestamp(value: Date | string | undefined): string | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

function parseRevision(annotations: Readonly<Record<string, string>>): number {
  const raw = annotations["deployment.kubernetes.io/revision"];
  if (!raw) {
    return 0;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function mapDeployment(dep: V1Deployment): K8sDeployment {
  const metadata = dep.metadata;
  const spec = dep.spec;
  const status = dep.status;
  const annotations = metadata?.annotations ?? {};
  const containers: K8sContainerSpec[] = (
    spec?.template?.spec?.containers ?? []
  )
    .filter((c) => c.name.length > 0 || (c.image ?? "").length > 0)
    .map((c) => ({ name: c.name, image: c.image ?? "" }));
  const primary = containers[0];

  const conditions = (status?.conditions ?? [])
    .filter((c) => c.type.length > 0)
    .map((c) => ({
      type: c.type,
      status: c.status,
      reason: c.reason && c.reason.length > 0 ? c.reason : undefined,
      message: c.message && c.message.length > 0 ? c.message : undefined,
    }));

  return {
    name: metadata?.name ?? "",
    namespace: metadata?.namespace ?? "",
    uid: metadata?.uid && metadata.uid.length > 0 ? metadata.uid : undefined,
    revision: parseRevision(annotations),
    desiredReplicas: spec?.replicas ?? 1,
    readyReplicas: status?.readyReplicas ?? 0,
    availableReplicas: status?.availableReplicas ?? 0,
    updatedReplicas: status?.updatedReplicas ?? 0,
    image: primary?.image ?? "",
    containerName: primary?.name ?? "app",
    containers,
    matchLabels: spec?.selector?.matchLabels ?? {},
    annotations,
    conditions,
  };
}

function mapPodList(list: V1PodList): K8sPodSummary[] {
  return list.items.map((pod) => {
    const containerStatuses = pod.status?.containerStatuses ?? [];
    const ready =
      containerStatuses.length > 0 &&
      containerStatuses.every((cs) => cs.ready === true);
    const restarts = containerStatuses.reduce(
      (sum, cs) =>
        sum + (Number.isFinite(cs.restartCount) ? cs.restartCount : 0),
      0,
    );
    const phase =
      pod.status?.phase && pod.status.phase.length > 0
        ? pod.status.phase
        : "Unknown";

    return {
      name: pod.metadata?.name ?? "",
      phase,
      ready,
      restarts,
      image: pod.spec?.containers?.[0]?.image ?? "",
      startedAt: formatTimestamp(pod.status?.startTime),
    };
  });
}

function mapReplicaSetList(list: V1ReplicaSetList): K8sReplicaSetSummary[] {
  const mapped = list.items.map((rs) => {
    const annotations = rs.metadata?.annotations ?? {};
    const containers: K8sContainerSpec[] = (
      rs.spec?.template?.spec?.containers ?? []
    )
      .filter((c) => c.name.length > 0 || (c.image ?? "").length > 0)
      .map((c) => ({ name: c.name, image: c.image ?? "" }));

    return {
      name: rs.metadata?.name ?? "",
      revision: parseRevision(annotations),
      image: containers[0]?.image ?? "",
      containers,
      desiredReplicas: rs.spec?.replicas ?? 0,
      readyReplicas: rs.status?.readyReplicas ?? 0,
      createdAt: formatTimestamp(rs.metadata?.creationTimestamp) ?? "",
    };
  });

  return mapped.sort((a, b) => b.revision - a.revision);
}

function httpStatusToPluginErrorCode(status: number): PluginErrorCode {
  if (status === 400 || status === 422) return "BAD_REQUEST";
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status >= 500) return "UNAVAILABLE";
  return "INTERNAL";
}

function extractBodyMessage(body: unknown): string | undefined {
  if (typeof body === "string" && body.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (isRecord(parsed) && typeof parsed["message"] === "string") {
        return parsed["message"];
      }
    } catch {
      return body;
    }
    return body;
  }
  if (Buffer.isBuffer(body) && body.length > 0) {
    return extractBodyMessage(body.toString("utf8"));
  }
  if (isRecord(body) && typeof body["message"] === "string") {
    return body["message"];
  }
  return undefined;
}

function toPluginError(err: unknown): unknown {
  if (err instanceof PluginError) {
    return err;
  }
  if (err instanceof ApiException) {
    const detail = extractBodyMessage(err.body) ?? err.message;
    return new PluginError(
      httpStatusToPluginErrorCode(err.code),
      `Kubernetes API ${err.code}: ${detail}`,
      { cause: err },
    );
  }
  return err;
}

function isNotFoundError(err: unknown): boolean {
  if (err instanceof PluginError && err.code === "NOT_FOUND") {
    return true;
  }
  if (err instanceof ApiException && err.code === 404) {
    return true;
  }
  return false;
}

function buildRequestOptions(
  args: BuildRequestOptionsArgs,
): ConfigurationOptions | undefined {
  let options: ConfigurationOptions | undefined;
  if (args.contentType) {
    options = setHeaderOptions("Content-Type", args.contentType, options);
  }
  if (args.signal) {
    const signal = args.signal;
    const signalMiddleware: ObservableMiddleware = {
      pre(request) {
        request.setSignal(signal);
        return new Observable(Promise.resolve(request));
      },
      post(response) {
        return new Observable(Promise.resolve(response));
      },
    };
    options = {
      ...options,
      middleware: [...(options?.middleware ?? []), signalMiddleware],
      middlewareMergeStrategy: "append",
    };
  }
  return options;
}

function buildKubeConfig(args: CreateK8sClientArgs): KubeConfig {
  if (args.kubeConfig) {
    return args.kubeConfig;
  }
  const kc = new KubeConfig();
  if (args.baseUrl) {
    const server = args.baseUrl.replace(/\/+$/, "");
    kc.loadFromClusterAndUser(
      {
        name: "custom",
        server,
        skipTLSVerify: server.startsWith("http://"),
      },
      {
        name: "custom-user",
        token: args.token,
      },
    );
    return kc;
  }
  kc.loadFromDefault();
  return kc;
}

function createClient(args: CreateK8sClientArgs = {}): AppK8sClient {
  let cachedAppsApi = args.appsApi;
  let cachedCoreApi = args.coreApi;
  let cachedCustomObjectsApi = args.customObjectsApi;
  let cachedKubeConfig: KubeConfig | null = null;

  const getKubeConfig = (): KubeConfig => {
    if (cachedKubeConfig === null) {
      cachedKubeConfig = buildKubeConfig(args);
    }
    return cachedKubeConfig;
  };

  const getAppsApi = () => {
    if (!cachedAppsApi) {
      cachedAppsApi = getKubeConfig().makeApiClient(AppsV1Api);
    }
    return cachedAppsApi;
  };

  const getCoreApi = () => {
    if (!cachedCoreApi) {
      cachedCoreApi = getKubeConfig().makeApiClient(CoreV1Api);
    }
    return cachedCoreApi;
  };

  const getCustomObjectsApi = () => {
    if (!cachedCustomObjectsApi) {
      cachedCustomObjectsApi = getKubeConfig().makeApiClient(CustomObjectsApi);
    }
    return cachedCustomObjectsApi;
  };

  return {
    async getDeployment(callArgs) {
      try {
        const dep = await getAppsApi().readNamespacedDeployment(
          {
            name: callArgs.name,
            namespace: callArgs.namespace,
          },
          buildRequestOptions({ signal: callArgs.signal }),
        );
        return mapDeployment(dep);
      } catch (err) {
        throw toPluginError(err);
      }
    },

    async listPods(callArgs) {
      try {
        const list = await getCoreApi().listNamespacedPod(
          {
            namespace: callArgs.namespace,
            labelSelector: callArgs.labelSelector,
          },
          buildRequestOptions({ signal: callArgs.signal }),
        );
        return mapPodList(list);
      } catch (err) {
        throw toPluginError(err);
      }
    },

    async listReplicaSets(callArgs) {
      try {
        const list = await getAppsApi().listNamespacedReplicaSet(
          {
            namespace: callArgs.namespace,
            labelSelector: callArgs.labelSelector,
          },
          buildRequestOptions({ signal: callArgs.signal }),
        );
        return mapReplicaSetList(list);
      } catch (err) {
        throw toPluginError(err);
      }
    },

    async patchDeployment(callArgs) {
      try {
        const dep = await getAppsApi().patchNamespacedDeployment(
          {
            name: callArgs.name,
            namespace: callArgs.namespace,
            body: callArgs.patch,
          },
          buildRequestOptions({
            contentType:
              callArgs.contentType ?? PatchStrategy.StrategicMergePatch,
            signal: callArgs.signal,
          }),
        );
        return mapDeployment(dep);
      } catch (err) {
        throw toPluginError(err);
      }
    },

    async patchInstance(callArgs) {
      try {
        await getCustomObjectsApi().patchNamespacedCustomObject(
          {
            group: "moonrake.io",
            version: "v1alpha1",
            namespace: callArgs.namespace,
            plural: "instances",
            name: callArgs.name,
            body: callArgs.patch,
          },
          buildRequestOptions({
            contentType: PatchStrategy.MergePatch,
            signal: callArgs.signal,
          }),
        );
      } catch (err) {
        throw toPluginError(err);
      }
    },
  };
}

let cachedDefaultClient: AppK8sClient | null = null;

const defaultClientFactory: AppK8sClientFactory = () => {
  if (cachedDefaultClient === null) {
    cachedDefaultClient = createClient();
  }
  return cachedDefaultClient;
};

let clientFactory: AppK8sClientFactory = defaultClientFactory;

function setClientFactory(factory: AppK8sClientFactory): void {
  clientFactory = factory;
}

function resetClientFactory(): void {
  clientFactory = defaultClientFactory;
  cachedDefaultClient = null;
}

function getClient(): AppK8sClient {
  return clientFactory();
}

function toLabelSelector(labels: Readonly<Record<string, string>>): string {
  return Object.entries(labels)
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
}

export const k8s = {
  createClient,
  getClient,
  setClientFactory,
  resetClientFactory,
  toPluginError,
  isNotFoundError,
  toLabelSelector,
};
