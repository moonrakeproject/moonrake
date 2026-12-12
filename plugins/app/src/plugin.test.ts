import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ActionValidationError,
  compileSettingsSchema,
  createCanProxy,
  PluginError,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import { createMemoryPlatform, createTestCaller } from "@moonrake/plugin/test";
import { appSettings } from "./components/app/settings.ts";
import panels from "./panels.ts";
import { plugin } from "./plugin.ts";

describe("@moonrake/plugin-app", () => {
  it("compiles settings schema metadata and serializes a valid plugin manifest", () => {
    const compiled = compileSettingsSchema(appSettings);
    assert.equal(compiled.type, "object");
    assert.equal(compiled.properties["sourceType"]?.title, "Source Type");
    assert.equal(
      compiled.properties["sourceType"]?.["x-moonrake"]?.group,
      "Source",
    );
    assert.equal(
      compiled.properties["command"]?.["x-moonrake"]?.widget,
      "tags",
    );
    assert.equal(compiled.properties["port"]?.["x-moonrake"]?.group, "Runtime");
    assert.equal(
      compiled.properties["replicas"]?.["x-moonrake"]?.group,
      "Scaling",
    );

    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
      uiEntry: "entry.js",
    });
    assert.equal(manifest.name, "app");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.uiEntry, "entry.js");
    assert.equal(
      manifest.backend?.image,
      "ghcr.io/moonrakeproject/plugin-app-backend:0.1.0",
    );
    assert.ok(manifest.backend?.image.endsWith("-backend:0.1.0"));
    assert.deepEqual(manifest.capabilities, [
      "component:read",
      "component:write",
    ]);
    assert.equal(manifest.componentTypes.length, 1);

    const appType = manifest.componentTypes[0];
    assert.ok(appType);
    assert.equal(appType.id, "app");
    assert.equal(appType.schemaVersion, 1);
    assert.equal(appType.workload.kind, "stateless");
    assert.equal(
      appType.workload.image,
      "{{ imageRef .settings.image .settings.tag }}",
    );
    assert.equal(appType.workload.replicas, "{{ .settings.replicas }}");
    assert.equal(appType.workload.inheritEnvVars, true);
    assert.deepEqual(appType.workload.ports, [
      { name: "http", port: "{{ .settings.port }}" },
    ]);
    assert.deepEqual(appType.workload.resources, {
      cpu: "{{ .settings.cpu }}",
      memory: "{{ .settings.memory }}",
    });
    assert.deepEqual(
      appType.outputs.map((o) => ({ name: o.name, value: o.value })),
      [
        { name: "HOST", value: "{{ .service.host }}" },
        { name: "PORT", value: "{{ .service.port.http }}" },
        {
          name: "INTERNAL_URL",
          value: "http://{{ .service.host }}:{{ .service.port.http }}",
        },
        { name: "URL", value: "{{ .route.url }}" },
      ],
    );

    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["overview", "deployments"],
    );
    assert.deepEqual(
      manifest.actions.map((a) => a.id),
      [
        "runtime-status",
        "runtime-scale",
        "deployments-list",
        "deployments-deploy",
        "deployments-rollback",
      ],
    );
  });

  it("evaluates panel visibility synchronously with createCanProxy", () => {
    const overview = panels.find((p) => p.id === "overview");
    const deployments = panels.find((p) => p.id === "deployments");
    assert.ok(overview?.visible);
    assert.ok(deployments?.visible);

    const baseCtx = {
      settings: appSettings.parse({}),
      component: {
        name: "web",
        type: "app",
        project: "acme",
        environment: "prod",
      },
    };

    const canStatusOnly = createCanProxy<typeof plugin.actions>(
      new Set(["runtime-status"]),
    );
    assert.equal(overview.visible({ ...baseCtx, can: canStatusOnly }), true);
    assert.equal(
      deployments.visible({ ...baseCtx, can: canStatusOnly }),
      false,
    );

    const canAll = createCanProxy<typeof plugin.actions>(
      new Set(["runtime-status", "deployments-list"]),
    );
    assert.equal(overview.visible({ ...baseCtx, can: canAll }), true);
    assert.equal(deployments.visible({ ...baseCtx, can: canAll }), true);
  });

  it("rejects invalid action inputs via Zod validation", async () => {
    const caller = createTestCaller(plugin, {
      component: "web",
      componentType: "app",
      platform: createMemoryPlatform(),
    });

    await assert.rejects(
      () => caller.runtime.scale({ replicas: -1 }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => caller.runtime.scale({ replicas: 101 }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => caller.deployments.deploy({ image: "" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => caller.deployments.rollback({ revision: 0 }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );
  });

  it("executes runtime and deployment actions through ctx.platform.component", async () => {
    const platform = createMemoryPlatform({
      settings: { image: "ghcr.io/acme/web:1.0.0", replicas: 2 },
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
    });

    const caller = createTestCaller(plugin, {
      component: "web",
      componentType: "app",
      platform,
    });

    const currentStatus = await caller.runtime.status();
    assert.equal(currentStatus.phase, "running");
    assert.equal(currentStatus.revision, 1);
    assert.equal(currentStatus.image, "ghcr.io/acme/web:1.0.0");
    assert.equal(currentStatus.pods.length, 1);

    const scaled = await caller.runtime.scale({ replicas: 4 });
    assert.deepEqual(scaled, { replicas: 4 });
    assert.equal(platform.getSettings()["replicas"], 4);

    const deployed = await caller.deployments.deploy({
      image: "ghcr.io/acme/web:2.0.0",
    });
    assert.equal(deployed.image, "ghcr.io/acme/web:2.0.0");
    assert.equal(deployed.revision, 3);
    assert.equal(platform.getSettings()["image"], "ghcr.io/acme/web:2.0.0");

    const listed = await caller.deployments.list();
    assert.equal(listed.currentRevision, 3);
    assert.equal(listed.revisions[0]?.revision, 3);
    assert.equal(listed.revisions[0]?.active, true);
    assert.equal(
      listed.revisions.some((r) => r.revision === 1 && !r.active),
      true,
    );

    const rolledBack = await caller.deployments.rollback({ revision: 1 });
    assert.equal(rolledBack.targetRevision, 1);
    assert.equal(rolledBack.image, "ghcr.io/acme/web:1.0.0");
    assert.equal(rolledBack.revision, 4);

    await assert.rejects(
      () => caller.deployments.rollback({ revision: 99 }),
      (err: unknown) => err instanceof PluginError && err.code === "NOT_FOUND",
    );
  });
});
