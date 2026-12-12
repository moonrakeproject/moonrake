import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AppsV1Api, CoreV1Api, KubeConfig } from "@kubernetes/client-node";
import { createTestServer } from "@moonrake/plugin/test";
import { K3sContainer } from "@testcontainers/k3s";
import { plugin } from "./plugin.ts";

interface WaitForArgs<T> {
  readonly description: string;
  readonly timeoutMs: number;
  readonly intervalMs?: number;
  readonly check: () => Promise<T | undefined>;
}

async function waitFor<T>(args: WaitForArgs<T>): Promise<T> {
  const intervalMs = args.intervalMs ?? 500;
  const deadline = Date.now() + args.timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const value = await args.check();
      if (value !== undefined) {
        return value;
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  const suffix =
    lastError instanceof Error ? ` (last error: ${lastError.message})` : "";
  throw new Error(
    `Timed out after ${args.timeoutMs}ms waiting for ${args.description}${suffix}`,
  );
}

describe("@moonrake/plugin-app integration (real k3s cluster)", () => {
  it("runs runtime.status, runtime.scale, deployments.deploy, deployments.list, and deployments.rollback against live k3s", async () => {
    const container = await new K3sContainer(
      "rancher/k3s:v1.31.4-k3s1",
    ).start();
    const tempDir = await mkdtemp(join(tmpdir(), "moonrake-app-k3s-"));
    const prevKubeConfig = process.env["KUBECONFIG"];

    try {
      const rawKubeConfig = container.getKubeConfig();
      const kubeconfigPath = join(tempDir, "kubeconfig.yaml");
      await writeFile(kubeconfigPath, rawKubeConfig, "utf8");
      process.env["KUBECONFIG"] = kubeconfigPath;

      const kubeConfig = new KubeConfig();
      kubeConfig.loadFromString(rawKubeConfig);

      const coreApi = kubeConfig.makeApiClient(CoreV1Api);
      const appsApi = kubeConfig.makeApiClient(AppsV1Api);

      const namespace = "moonrake-app-it";
      const deploymentName = "demo";
      const initialImage = "registry.k8s.io/pause:3.9";
      const updatedImage = "registry.k8s.io/pause:3.10";

      await coreApi.createNamespace({
        body: {
          metadata: {
            name: namespace,
          },
        },
      });

      await appsApi.createNamespacedDeployment({
        namespace,
        body: {
          metadata: {
            name: deploymentName,
            namespace,
            labels: {
              "moonrake.io/component": deploymentName,
            },
          },
          spec: {
            replicas: 1,
            selector: {
              matchLabels: {
                "moonrake.io/component": deploymentName,
              },
            },
            template: {
              metadata: {
                labels: {
                  "moonrake.io/component": deploymentName,
                },
              },
              spec: {
                containers: [
                  {
                    name: "app",
                    image: initialImage,
                  },
                ],
              },
            },
          },
        },
      });

      const server = await createTestServer(plugin, {
        token: "app-integration-token",
        context: {
          project: "acme",
          environment: "integration",
          namespace,
          component: deploymentName,
          componentType: "app",
          actor: { user: "deployer", groups: ["moonrake:deployers"] },
        },
      });

      try {
        // 1. Wait for k3s Deployment controller to reconcile revision 1 and verify runtime.status
        const initialStatus = await waitFor({
          description: "Deployment revision 1 in k3s",
          timeoutMs: 60_000,
          check: async () => {
            const status = await server.caller.runtime.status();
            return status.revision >= 1 ? status : undefined;
          },
        });
        assert.equal(initialStatus.desiredReplicas, 1);
        assert.equal(initialStatus.image, initialImage);
        assert.equal(initialStatus.revision, 1);

        // 2. runtime.scale to 2 replicas and verify real Deployment spec in k3s
        const scaled = await server.caller.runtime.scale({ replicas: 2 });
        assert.equal(scaled.replicas, 2);

        const afterScaleDep = await appsApi.readNamespacedDeployment({
          name: deploymentName,
          namespace,
        });
        assert.equal(afterScaleDep.spec?.replicas, 2);

        const scaledStatus = await server.caller.runtime.status();
        assert.equal(scaledStatus.desiredReplicas, 2);

        // 3. deployments.deploy new image tag, triggering ReplicaSet revision 2 in k3s
        const deployed = await server.caller.deployments.deploy({
          tag: "3.10",
        });
        assert.equal(deployed.image, updatedImage);
        assert.ok(deployed.restartedAt.length > 0);

        // 4. deployments.list verifies real ReplicaSet history in k3s
        const history = await waitFor({
          description: "ReplicaSet revision 2 in k3s",
          timeoutMs: 60_000,
          check: async () => {
            const listed = await server.caller.deployments.list();
            const hasRev1 = listed.revisions.some(
              (r) => r.revision === 1 && r.image === initialImage,
            );
            const hasRev2 = listed.revisions.some(
              (r) => r.revision === 2 && r.image === updatedImage && r.active,
            );
            return listed.currentRevision >= 2 && hasRev1 && hasRev2
              ? listed
              : undefined;
          },
        });
        assert.equal(history.currentRevision, 2);
        assert.ok(history.revisions.length >= 2);

        // 5. deployments.rollback to revision 1 and verify image reverted on real Deployment
        const rolledBack = await server.caller.deployments.rollback({
          revision: 1,
        });
        assert.equal(rolledBack.targetRevision, 1);
        assert.equal(rolledBack.image, initialImage);

        const revertedDep = await appsApi.readNamespacedDeployment({
          name: deploymentName,
          namespace,
        });
        assert.equal(
          revertedDep.spec?.template?.spec?.containers?.[0]?.image,
          initialImage,
        );

        const revertedStatus = await server.caller.runtime.status();
        assert.equal(revertedStatus.image, initialImage);
      } finally {
        await server.close();
      }
    } finally {
      if (prevKubeConfig === undefined) {
        delete process.env["KUBECONFIG"];
      } else {
        process.env["KUBECONFIG"] = prevKubeConfig;
      }
      await rm(tempDir, { recursive: true, force: true });
      await container.stop();
    }
  });
});
