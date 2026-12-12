import { expect } from "@playwright/test";

import type { ProjectHandle } from "../types.ts";
import { core } from "./client.ts";

export interface PodAssertionArgs {
  component: string;
  imageContains?: string;
  phase?: "Running" | "Pending" | "Succeeded" | "Failed" | "Unknown";
}

export interface RegistrySecretAssertionArgs {
  name: string;
  namespace?: string;
}

export async function namespace(
  project: ProjectHandle,
  timeoutMs = 30_000,
): Promise<void> {
  const api = core();
  await expect
    .poll(
      async () => {
        try {
          const ns = await api.readNamespace({ name: project.namespace });
          return ns.metadata?.labels?.["moonrake.io/project"] ?? null;
        } catch {
          return null;
        }
      },
      { timeout: timeoutMs, intervals: [500, 1_000, 2_000] },
    )
    .toBe(project.slug);
}

export async function pod(
  project: ProjectHandle,
  input: PodAssertionArgs,
  timeoutMs = 120_000,
): Promise<void> {
  const api = core();
  const wantPhase = input.phase ?? "Running";

  await expect
    .poll(
      async () => {
        const pods = await api.listNamespacedPod({
          namespace: project.namespace,
          labelSelector: `moonrake.io/component=${input.component}`,
        });
        const p = pods.items[0];
        if (!p) return null;
        if (
          input.imageContains &&
          !p.spec?.containers?.[0]?.image?.includes(input.imageContains)
        ) {
          return null;
        }
        return p.status?.phase ?? null;
      },
      { timeout: timeoutMs, intervals: [1_000, 2_000] },
    )
    .toBe(wantPhase);
}

export async function registrySecret(
  input: RegistrySecretAssertionArgs,
  timeoutMs = 30_000,
): Promise<void> {
  const api = core();
  const ns = input.namespace ?? "moonrake";

  await expect
    .poll(
      async () => {
        try {
          const sec = await api.readNamespacedSecret({
            name: input.name,
            namespace: ns,
          });
          return sec.type ?? null;
        } catch {
          return null;
        }
      },
      { timeout: timeoutMs, intervals: [500, 1_000, 2_000] },
    )
    .toBe("kubernetes.io/dockerconfigjson");
}
