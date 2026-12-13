import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActionValidationError, PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

describe("@moonrake/plugins (app)", () => {
  const t = testPlugin(plugin);

  it("exposes app panels and actions in the unified manifest", () => {
    const manifest = t.validate({ uiEntry: "entry.js" });
    assert.equal(manifest.name, "moonrake");
    assert.ok(manifest.capabilities?.includes("component:read"));
    assert.ok(manifest.capabilities?.includes("component:write"));
    assert.deepEqual(
      manifest.panels
        .filter((p) => p.componentTypes.includes("app"))
        .map((p) => p.id),
      ["overview", "deployments"],
    );
    assert.deepEqual(
      manifest.actions.filter((a) => a.id.startsWith("app-")).map((a) => a.id),
      [
        "app-runtime-status",
        "app-runtime-scale",
        "app-deployments-list",
        "app-deployments-deploy",
        "app-deployments-rollback",
      ],
    );
  });

  it("renders workload imageRef, replicas, port, resources, and outputs", () => {
    const custom = t
      .component("app", {
        image: "ghcr.io/acme/web",
        tag: "1.2.3",
        replicas: 3,
        port: 3000,
        cpu: "500m",
        memory: "512Mi",
      })
      .with({
        project: "acme",
        environment: "prod",
        namespace: "acme-prod",
        component: "web",
      });

    assert.equal(custom.workload.kind, "stateless");
    assert.equal(custom.workload.image, "ghcr.io/acme/web:1.2.3");
    assert.equal(custom.workload.replicas, 3);
    assert.equal(custom.workload.inheritEnvVars, true);
    assert.deepEqual(custom.workload.ports, [
      { name: "http", port: 3000, protocol: "TCP" },
    ]);
    assert.deepEqual(custom.workload.resources, {
      cpu: "500m",
      memory: "512Mi",
    });
    assert.equal(custom.outputs.HOST, "web.acme-prod.svc");
    assert.equal(custom.outputs.PORT, "3000");
    assert.equal(custom.outputs.INTERNAL_URL, "http://web.acme-prod.svc:3000");

    // Embedded tag in image takes precedence over tag setting
    const defaults = t.component("app");
    assert.equal(defaults.workload.image, "nginx:alpine");
    assert.equal(defaults.workload.replicas, 1);
  });

  it("enforces role-based panel visibility and RBAC action permissions", async () => {
    const app = t.component("app").with({
      project: "acme",
      environment: "prod",
      component: "web",
    });

    const viewer = app.with({ role: "viewer" });
    assert.deepEqual(viewer.visiblePanels(), ["overview", "deployments"]);
    const status = await viewer.actions.app.runtime.status();
    assert.equal(status.phase, "running");
    await assert.rejects(
      () => viewer.actions.app.runtime.scale({ replicas: 2 }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        viewer.actions.app.deployments.deploy({ image: "ghcr.io/acme/web:2" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => viewer.actions.app.deployments.rollback({ revision: 1 }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const deployer = app.with({ role: "deployer" });
    assert.deepEqual(
      await deployer.actions.app.runtime.scale({ replicas: 2 }),
      {
        replicas: 2,
      },
    );

    const none = app.with({ role: "none" });
    assert.deepEqual(none.visiblePanels(), []);
    await assert.rejects(
      () => none.actions.app.runtime.status(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    assert.deepEqual(
      app.with({ allow: ["app.runtime.status"] }).visiblePanels(),
      ["overview"],
    );
    assert.deepEqual(
      app.with({ allow: ["app.deployments.list"] }).visiblePanels(),
      ["deployments"],
    );
  });

  it("rejects invalid action inputs via Zod validation", async () => {
    const app = t.component("app").with({ component: "web" });

    await assert.rejects(
      () => app.actions.app.runtime.scale({ replicas: -1 }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => app.actions.app.runtime.scale({ replicas: 101 }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => app.actions.app.deployments.deploy({ image: "" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => app.actions.app.deployments.rollback({ revision: 0 }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );
  });

  it("executes runtime and deployment actions through ctx.platform.component", async () => {
    const app = t
      .component("app", { image: "ghcr.io/acme/web:1.0.0", replicas: 2 })
      .with({
        component: "web",
        platform: {
          status: {
            revision: 1,
            image: "ghcr.io/acme/web:1.0.0",
            desiredReplicas: 2,
            readyReplicas: 2,
            availableReplicas: 2,
            updatedReplicas: 2,
            pods: [
              {
                name: "web-0",
                phase: "Running",
                ready: true,
                restarts: 0,
                image: "ghcr.io/acme/web:1.0.0",
                startedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          },
        },
      });

    const currentStatus = await app.actions.app.runtime.status();
    assert.equal(currentStatus.phase, "running");
    assert.equal(currentStatus.revision, 1);
    assert.equal(currentStatus.image, "ghcr.io/acme/web:1.0.0");
    assert.equal(currentStatus.pods.length, 1);

    const scaled = await app.actions.app.runtime.scale({ replicas: 4 });
    assert.deepEqual(scaled, { replicas: 4 });
    assert.equal(app.platform.getSettings()["replicas"], 4);

    const deployed = await app.actions.app.deployments.deploy({
      image: "ghcr.io/acme/web:2.0.0",
    });
    assert.equal(deployed.image, "ghcr.io/acme/web:2.0.0");
    assert.equal(deployed.revision, 3);
    assert.equal(app.platform.getSettings()["image"], "ghcr.io/acme/web:2.0.0");

    const listed = await app.actions.app.deployments.list();
    assert.equal(listed.currentRevision, 3);
    assert.equal(listed.revisions[0]?.revision, 3);
    assert.equal(listed.revisions[0]?.active, true);
    assert.equal(
      listed.revisions.some((r) => r.revision === 1 && !r.active),
      true,
    );

    const rolledBack = await app.actions.app.deployments.rollback({
      revision: 1,
    });
    assert.equal(rolledBack.targetRevision, 1);
    assert.equal(rolledBack.image, "ghcr.io/acme/web:1.0.0");
    assert.equal(rolledBack.revision, 4);

    await assert.rejects(
      () => app.actions.app.deployments.rollback({ revision: 99 }),
      (err: unknown) => err instanceof PluginError && err.code === "NOT_FOUND",
    );
  });
});
