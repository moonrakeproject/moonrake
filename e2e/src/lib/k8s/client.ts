import {
  AppsV1Api,
  CoreV1Api,
  CustomObjectsApi,
  KubeConfig,
  NetworkingV1Api,
  RbacAuthorizationV1Api,
} from "@kubernetes/client-node";

import { KUBECONFIG } from "../../../config.ts";

export function kubeconfig(path: string = KUBECONFIG): KubeConfig {
  const kc = new KubeConfig();
  kc.loadFromFile(path);
  return kc;
}

export function core(path?: string): CoreV1Api {
  return kubeconfig(path).makeApiClient(CoreV1Api);
}

export function apps(path?: string): AppsV1Api {
  return kubeconfig(path).makeApiClient(AppsV1Api);
}

export function custom(path?: string): CustomObjectsApi {
  return kubeconfig(path).makeApiClient(CustomObjectsApi);
}

export function networking(path?: string): NetworkingV1Api {
  return kubeconfig(path).makeApiClient(NetworkingV1Api);
}

export function rbacApi(path?: string): RbacAuthorizationV1Api {
  return kubeconfig(path).makeApiClient(RbacAuthorizationV1Api);
}

export function namespaceFor(slug: string, env = "production"): string {
  return `${slug}-${env}`;
}
