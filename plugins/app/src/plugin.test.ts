import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApiException } from "@kubernetes/client-node";
import {
  ActionValidationError,
  compileSettingsSchema,
  createCanProxy,
  PluginError,
  type PluginErrorCode,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import { createTestCaller } from "@moonrake/plugin/test";
import { appSettings } from "./component.ts";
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
    assert.equal(manifest.componentTypes.length, 1);

    const appType = manifest.componentTypes[0];
    assert.ok(appType);
    assert.equal(appType.id, "app");
    assert.equal(appType.schemaVersion, 1);
    assert.deepEqual(
      appType.outputs.map((o) => o.name),
      ["HOST", "PORT", "INTERNAL_URL", "URL"],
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

  it("maps Kubernetes ApiException status codes via PluginError.fromError", () => {
    const statusMappings: readonly (readonly [number, PluginErrorCode])[] = [
      [400, "BAD_REQUEST"],
      [401, "UNAUTHORIZED"],
      [403, "FORBIDDEN"],
      [404, "NOT_FOUND"],
      [409, "CONFLICT"],
      [503, "UNAVAILABLE"],
    ];

    for (const [httpStatus, expectedCode] of statusMappings) {
      const apiErr = new ApiException(
        httpStatus,
        `HTTP ${httpStatus}`,
        JSON.stringify({ message: `k8s error ${httpStatus}` }),
        {},
      );
      const mapped = PluginError.fromError(apiErr);
      assert.equal(mapped.code, expectedCode);
      assert.equal(mapped.message, `k8s error ${httpStatus}`);
    }
  });
});
