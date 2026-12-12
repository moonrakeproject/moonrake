import {
  ApiException,
  AppsV1Api,
  type ConfigurationOptions,
  CoreV1Api,
  CustomObjectsApi,
  KubeConfig,
  Observable,
  type ObservableMiddleware,
  setHeaderOptions,
} from "@kubernetes/client-node";

export interface K8sClients {
  readonly apps: AppsV1Api;
  readonly core: CoreV1Api;
  readonly customObjects: CustomObjectsApi;
}

let cachedEnvKey: string | undefined;
let cachedClients: K8sClients | undefined;

function getClients(): K8sClients {
  const envKey = process.env["KUBECONFIG"] ?? "";
  if (cachedClients !== undefined && cachedEnvKey === envKey) {
    return cachedClients;
  }
  const kc = new KubeConfig();
  kc.loadFromDefault();
  cachedEnvKey = envKey;
  cachedClients = {
    apps: kc.makeApiClient(AppsV1Api),
    core: kc.makeApiClient(CoreV1Api),
    customObjects: kc.makeApiClient(CustomObjectsApi),
  };
  return cachedClients;
}

function withAbortSignal(
  signal: AbortSignal,
  contentType?: string,
): ConfigurationOptions {
  const base = contentType
    ? setHeaderOptions("Content-Type", contentType)
    : undefined;
  const middleware: ObservableMiddleware = {
    pre(request) {
      request.setSignal(signal);
      return new Observable(Promise.resolve(request));
    },
    post(response) {
      return new Observable(Promise.resolve(response));
    },
  };
  return {
    ...base,
    middleware: [...(base?.middleware ?? []), middleware],
    middlewareMergeStrategy: "append",
  };
}

function isNotFound(err: unknown): boolean {
  return err instanceof ApiException && err.code === 404;
}

function parseRevision(
  annotations: Readonly<Record<string, string>> | undefined,
): number {
  const parsed = Number.parseInt(
    annotations?.["deployment.kubernetes.io/revision"] ?? "",
    10,
  );
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function toLabelSelector(
  labels: Readonly<Record<string, string>> | undefined,
  fallbackInstance: string,
): string {
  const entries = Object.entries(labels ?? {});
  return entries.length > 0
    ? entries.map(([key, value]) => `${key}=${value}`).join(",")
    : `app.kubernetes.io/instance=${fallbackInstance}`;
}

export const k8s = {
  getClients,
  withAbortSignal,
  isNotFound,
  parseRevision,
  toLabelSelector,
};
