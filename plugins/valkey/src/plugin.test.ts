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
import { createTestCaller } from "@moonrake/plugin/test";
import { valkeySettings } from "./components/valkey/settings.ts";
import panels from "./panels.ts";
import { plugin } from "./plugin.ts";

describe("@moonrake/plugin-valkey", () => {
  it("compiles settings schema metadata and serializes a valid plugin manifest", () => {
    const compiled = compileSettingsSchema(valkeySettings);
    assert.equal(compiled.type, "object");
    assert.equal(compiled.properties["version"]?.title, "Valkey Version");
    assert.equal(
      compiled.properties["version"]?.["x-moonrake"]?.group,
      "Engine",
    );
    assert.equal(compiled.properties["memoryMb"]?.["x-moonrake"]?.unit, "MiB");
    assert.equal(
      compiled.properties["storageSize"]?.["x-moonrake"]?.group,
      "Storage",
    );
    assert.equal(compiled.properties["passwordSecretRef"], undefined);

    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
      uiEntry: "entry.js",
    });
    assert.equal(manifest.name, "valkey");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.uiEntry, "entry.js");
    assert.equal(
      manifest.backend?.image,
      "ghcr.io/moonrakeproject/plugin-valkey-backend:0.1.0",
    );
    assert.ok(manifest.backend?.image.endsWith("-backend:0.1.0"));
    assert.equal(manifest.capabilities, undefined);
    assert.equal(manifest.componentTypes.length, 1);

    const valkeyType = manifest.componentTypes[0];
    assert.ok(valkeyType);
    assert.equal(valkeyType.id, "valkey");
    assert.equal(valkeyType.icon, "zap");
    assert.equal(valkeyType.workload.kind, "stateful");
    assert.equal(
      valkeyType.workload.image,
      "valkey/valkey:{{ .settings.version }}-alpine",
    );
    assert.deepEqual(valkeyType.workload.ports, [
      { name: "valkey", port: 6379 },
    ]);
    assert.deepEqual(valkeyType.workload.secrets, {
      password: { generate: "alphanumeric", length: 32 },
    });
    assert.deepEqual(valkeyType.workload.probes, {
      readiness: {
        tcpSocket: { port: "valkey" },
      },
    });
    assert.deepEqual(
      valkeyType.outputs.map((o) => ({
        name: o.name,
        sensitive: Boolean(o.sensitive),
      })),
      [
        { name: "VALKEY_HOST", sensitive: false },
        { name: "VALKEY_PORT", sensitive: false },
        { name: "VALKEY_PASSWORD", sensitive: true },
        { name: "VALKEY_URL", sensitive: true },
        { name: "REDIS_URL", sensitive: true },
      ],
    );

    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["keys"],
    );
    assert.deepEqual(
      manifest.actions.map((a) => a.id),
      ["keys-scan", "keys-get", "keys-set", "keys-del", "stats-get"],
    );
  });

  it("evaluates panel visibility synchronously with createCanProxy", () => {
    const keysPanel = panels.find((p) => p.id === "keys");
    assert.ok(keysPanel?.visible);

    const baseCtx = {
      settings: valkeySettings.parse({}),
      component: {
        name: "cache",
        type: "valkey",
        project: "acme",
        environment: "prod",
      },
    };

    const canScan = createCanProxy<typeof plugin.actions>(
      new Set(["keys-scan"]),
    );
    const canStatsOnly = createCanProxy<typeof plugin.actions>(
      new Set(["stats-get"]),
    );

    assert.equal(keysPanel.visible({ ...baseCtx, can: canScan }), true);
    assert.equal(keysPanel.visible({ ...baseCtx, can: canStatsOnly }), false);
  });

  it("rejects invalid action inputs via Zod validation before connecting", async () => {
    const caller = createTestCaller(plugin, {
      component: "cache",
      componentType: "valkey",
    });

    await assert.rejects(
      () => caller.keys.get({ key: "" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => caller.keys.del({ keys: [] }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => caller.keys.scan({ count: 0 }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () =>
        caller.keys.set({
          key: "session:1",
          type: "string",
          value: "ok",
          ttlSeconds: 0,
        }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );
  });

  it("maps Redis auth, loading, and network errors via PluginError.fromError", () => {
    const wrongPass = PluginError.fromError(
      new Error("WRONGPASS invalid username-password pair"),
    );
    assert.equal(wrongPass.code, "UNAUTHORIZED");

    const noAuth = PluginError.fromError(
      new Error("NOAUTH Authentication required."),
    );
    assert.equal(noAuth.code, "UNAUTHORIZED");

    const loading = PluginError.fromError(
      new Error("LOADING Valkey is loading the dataset in memory"),
    );
    assert.equal(loading.code, "UNAVAILABLE");

    const connRefused = PluginError.fromError(
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6379"), {
        code: "ECONNREFUSED",
      }),
    );
    assert.equal(connRefused.code, "UNAVAILABLE");
  });
});
