import {
  ApiException,
  AppsV1Api,
  BatchV1Api,
  type ConfigurationOptions,
  CoreV1Api,
  CustomObjectsApi,
  KubeConfig,
  Observable,
  type ObservableMiddleware,
  PatchStrategy,
  setHeaderOptions,
} from "@kubernetes/client-node";
import { PluginError } from "./define.js";

export type K8sPatchKind = "strategic" | "merge" | "json";

export interface K8sRequestOptionsArgs {
  readonly signal?: AbortSignal;
  readonly patch?: K8sPatchKind;
}

export interface K8sClients {
  readonly config: KubeConfig;
  readonly apps: AppsV1Api;
  readonly core: CoreV1Api;
  readonly batch: BatchV1Api;
  readonly customObjects: CustomObjectsApi;
}

const PATCH_CONTENT_TYPE: Readonly<Record<K8sPatchKind, PatchStrategy>> = {
  strategic: PatchStrategy.StrategicMergePatch,
  merge: PatchStrategy.MergePatch,
  json: PatchStrategy.JsonPatch,
};

let cachedKubeConfigKey: string | undefined;
let cachedKubeConfig: KubeConfig | undefined;
const clientsByConfig = new WeakMap<KubeConfig, K8sClients>();

export function kubeConfig(): KubeConfig {
  const envKey = process.env.KUBECONFIG ?? "";
  if (cachedKubeConfig !== undefined && cachedKubeConfigKey === envKey) {
    return cachedKubeConfig;
  }
  const kc = new KubeConfig();
  kc.loadFromDefault();
  cachedKubeConfigKey = envKey;
  cachedKubeConfig = kc;
  return kc;
}

export function clients(kc?: KubeConfig): K8sClients {
  const config = kc ?? kubeConfig();
  const cached = clientsByConfig.get(config);
  if (cached !== undefined) {
    return cached;
  }
  const bundle: K8sClients = {
    config,
    apps: config.makeApiClient(AppsV1Api),
    core: config.makeApiClient(CoreV1Api),
    batch: config.makeApiClient(BatchV1Api),
    customObjects: config.makeApiClient(CustomObjectsApi),
  };
  clientsByConfig.set(config, bundle);
  return bundle;
}

export function requestOptions(
  args?: K8sRequestOptionsArgs,
): ConfigurationOptions | undefined {
  let opts: ConfigurationOptions | undefined;
  if (args?.patch !== undefined) {
    opts = setHeaderOptions("Content-Type", PATCH_CONTENT_TYPE[args.patch]);
  }
  if (args?.signal !== undefined) {
    const signal = args.signal;
    const middleware: ObservableMiddleware = {
      pre(request) {
        request.setSignal(signal);
        return new Observable(Promise.resolve(request));
      },
      post(response) {
        return new Observable(Promise.resolve(response));
      },
    };
    opts = {
      ...opts,
      middleware: [...(opts?.middleware ?? []), middleware],
      middlewareMergeStrategy: "append",
    };
  }
  return opts;
}

export function isNotFound(err: unknown): boolean {
  if (err instanceof PluginError) {
    return err.code === "NOT_FOUND";
  }
  if (err instanceof ApiException) {
    return err.code === 404;
  }
  return false;
}

export function parseRevision(
  annotations?: Readonly<Record<string, string>>,
): number {
  const raw = annotations?.["deployment.kubernetes.io/revision"]?.trim();
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return 0;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function toLabelSelector(
  labels: Readonly<Record<string, string>>,
): string {
  return Object.entries(labels)
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
}

export const k8s = {
  kubeConfig,
  clients,
  requestOptions,
  isNotFound,
  parseRevision,
  toLabelSelector,
};
