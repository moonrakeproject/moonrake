import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMemoryPlatform, createTestServer } from "@moonrake/plugin/test";
import { plugin } from "./plugin.ts";

const CONNECT_CODE_NOT_FOUND = 5;

function isNotFoundConnectError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === "ConnectError" &&
    "code" in err &&
    err.code === CONNECT_CODE_NOT_FOUND
  );
}

describe("@moonrake/plugin-app integration (ConnectRPC + memory platform)", () => {
  it("runs runtime.status, runtime.scale, deployments.deploy, deployments.list, and deployments.rollback over ConnectRPC", async () => {
    const initialImage = "ghcr.io/acme/demo:1.0.0";
    const updatedImage = "ghcr.io/acme/demo:2.0.0";

    const platform = createMemoryPlatform({
      settings: {
        image: initialImage,
        tag: "1.0.0",
        replicas: 1,
      },
      status: {
        revision: 1,
        image: initialImage,
        desiredReplicas: 1,
        readyReplicas: 1,
        availableReplicas: 1,
        updatedReplicas: 1,
        pods: [
          {
            name: "demo-abc123",
            phase: "Running",
            ready: true,
            restarts: 0,
            image: initialImage,
            startedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    });

    const server = await createTestServer(plugin, {
      token: "app-integration-token",
      platform,
      context: {
        project: "acme",
        environment: "integration",
        namespace: "acme-integration",
        component: "demo",
        componentType: "app",
        actor: { user: "deployer", groups: ["moonrake:deployers"] },
      },
    });

    try {
      // 1. runtime.status reports initial running state and pod health
      const initialStatus = await server.caller.runtime.status();
      assert.equal(initialStatus.phase, "running");
      assert.equal(initialStatus.desiredReplicas, 1);
      assert.equal(initialStatus.readyReplicas, 1);
      assert.equal(initialStatus.image, initialImage);
      assert.equal(initialStatus.revision, 1);
      assert.equal(initialStatus.pods.length, 1);
      assert.equal(initialStatus.pods[0]?.name, "demo-abc123");

      // 2. runtime.scale persists replicas via platform.component.updateSettings
      const scaled = await server.caller.runtime.scale({ replicas: 3 });
      assert.deepEqual(scaled, { replicas: 3 });
      assert.equal(platform.getSettings()["replicas"], 3);

      platform.setStatus({
        desiredReplicas: 3,
        readyReplicas: 1,
        availableReplicas: 1,
        updatedReplicas: 1,
      });
      const scalingStatus = await server.caller.runtime.status();
      assert.equal(scalingStatus.phase, "deploying");
      assert.equal(scalingStatus.desiredReplicas, 3);

      // 3. deployments.deploy updates image/tag settings and bumps revision
      const deployed = await server.caller.deployments.deploy({
        image: updatedImage,
        tag: "2.0.0",
      });
      assert.equal(deployed.image, updatedImage);
      assert.equal(deployed.revision, 3);
      assert.ok(deployed.restartedAt.length > 0);
      assert.equal(platform.getSettings()["image"], updatedImage);
      assert.equal(platform.getSettings()["tag"], "2.0.0");

      // 4. deployments.list returns sorted revision history with active marker
      const history = await server.caller.deployments.list();
      assert.equal(history.currentRevision, 3);
      assert.equal(history.revisions.length, 3);
      assert.equal(history.revisions[0]?.revision, 3);
      assert.equal(history.revisions[0]?.image, updatedImage);
      assert.equal(history.revisions[0]?.active, true);
      assert.equal(
        history.revisions.some(
          (rev) =>
            rev.revision === 1 && rev.image === initialImage && !rev.active,
        ),
        true,
      );

      // 5. deployments.rollback to revision 1 reverts image and settings
      const rolledBack = await server.caller.deployments.rollback({
        revision: 1,
      });
      assert.equal(rolledBack.targetRevision, 1);
      assert.equal(rolledBack.image, initialImage);
      assert.equal(rolledBack.revision, 4);
      assert.equal(platform.getSettings()["image"], initialImage);
      assert.equal(platform.getSettings()["replicas"], 1);

      const revertedStatus = await server.caller.runtime.status();
      assert.equal(revertedStatus.image, initialImage);
      assert.equal(revertedStatus.revision, 4);

      // 6. deployments.rollback with missing revision returns ConnectError NotFound
      await assert.rejects(
        () => server.caller.deployments.rollback({ revision: 999 }),
        (err: unknown) => isNotFoundConnectError(err),
      );
    } finally {
      await server.close();
    }
  });
});
