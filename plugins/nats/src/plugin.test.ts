import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ActionValidationError,
  createCanProxy,
  PluginError,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import {
  createTestCaller,
  type TestActionContextOverrides,
} from "@moonrake/plugin/test";
import { nats, natsSettings } from "./component.ts";
import panels from "./panels.ts";
import { plugin } from "./plugin.ts";

function createTestContextOverrides(
  overrides?: TestActionContextOverrides,
): TestActionContextOverrides {
  return {
    project: "acme",
    environment: "prod",
    namespace: "acme-prod",
    component: "events-bus",
    componentType: "nats",
    actor: { user: "alice@acme.io", groups: ["editors"] },
    settings: natsSettings.parse({}),
    variables: {},
    outputs: {
      NATS_HOST: "events-bus.acme-prod.svc",
      NATS_PORT: "4222",
      NATS_USER: "nats",
      NATS_PASSWORD: "secret",
      NATS_URL: "nats://nats:secret@events-bus.acme-prod.svc:4222",
    },
    ...overrides,
  };
}

describe("@moonrake/plugin-nats", () => {
  it("serializes a valid manifest with compiled settings schema and zero Kubernetes RBAC permissions", () => {
    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
    });

    assert.equal(manifest.name, "nats");
    assert.equal(manifest.version, "0.1.0");
    assert.deepEqual(manifest.backend, {
      image: "ghcr.io/moonrakeproject/plugin-nats-backend:0.1.0",
      port: 8080,
      healthPath: "/healthz",
    });
    assert.equal(manifest.declaredPermissions, undefined);
    assert.equal(manifest.componentTypes.length, 1);

    const ct = manifest.componentTypes[0];
    assert.ok(ct);
    assert.equal(ct.id, "nats");
    assert.equal(ct.icon, "radio");
    assert.equal(ct.schemaVersion, 1);
    assert.equal(ct.chart, "charts/nats");

    const maxMemProp = ct.settingsSchema.properties["maxMemoryMb"];
    assert.ok(maxMemProp);
    assert.equal(maxMemProp.title, "Max Memory");
    assert.equal(maxMemProp["x-moonrake"]?.unit, "MB");
    assert.equal(maxMemProp["x-moonrake"]?.group, "JetStream");

    const storageProp = ct.settingsSchema.properties["storageSize"];
    assert.ok(storageProp);
    assert.deepEqual(storageProp.examples, ["10Gi", "50Gi"]);
    assert.equal(storageProp["x-moonrake"]?.group, "Storage");

    assert.deepEqual(
      ct.outputs.map((o) => o.name),
      ["NATS_HOST", "NATS_PORT", "NATS_USER", "NATS_PASSWORD", "NATS_URL"],
    );
    assert.equal(
      ct.outputs.find((o) => o.name === "NATS_PASSWORD")?.sensitive,
      true,
    );
    assert.equal(
      ct.outputs.find((o) => o.name === "NATS_URL")?.sensitive,
      true,
    );

    assert.deepEqual(
      manifest.actions.map((a) => a.id),
      [
        "streams-list",
        "streams-consumers",
        "streams-create",
        "subjects-publish",
        "subjects-watch",
      ],
    );
    assert.equal(
      manifest.actions.find((a) => a.id === "subjects-watch")?.streaming,
      true,
    );
    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["streams"],
    );
    assert.equal(nats.displayName, "NATS");
  });

  it("evaluates panel visibility via definePanels and createCanProxy", () => {
    const streamsPanel = panels.find((p) => p.id === "streams");
    assert.ok(streamsPanel?.visible);

    const defaultSettings = natsSettings.parse({});
    const componentSummary = {
      name: "events-bus",
      type: "nats",
      project: "acme",
      environment: "prod",
    };

    const allowedCan = createCanProxy<typeof plugin.actions>(
      new Set(["streams-list"]),
    );
    assert.equal(
      streamsPanel.visible({
        can: allowedCan,
        settings: defaultSettings,
        component: componentSummary,
      }),
      true,
    );

    const deniedCan = createCanProxy<typeof plugin.actions>(
      new Set(["subjects-publish"]),
    );
    assert.equal(
      streamsPanel.visible({
        can: deniedCan,
        settings: defaultSettings,
        component: componentSummary,
      }),
      false,
    );
  });

  it("enforces JetStream-disabled precondition and input validation without opening a connection", async () => {
    const jsDisabledCaller = createTestCaller(
      plugin,
      createTestContextOverrides({
        settings: natsSettings.parse({ jetstreamEnabled: false }),
      }),
    );

    await assert.rejects(
      () => jsDisabledCaller.streams.list(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
    await assert.rejects(
      () => jsDisabledCaller.streams.consumers({ stream: "orders" }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
    await assert.rejects(
      () =>
        jsDisabledCaller.streams.create({
          name: "orders",
          subjects: ["orders.*"],
        }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );

    const caller = createTestCaller(plugin, createTestContextOverrides());

    await assert.rejects(
      () => caller.subjects.publish({ subject: "   ", payload: "hello" }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );
    await assert.rejects(
      () =>
        caller.streams.create({
          name: "EMPTY",
          subjects: ["   "],
        }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );
    await assert.rejects(
      () =>
        caller.streams.create({
          name: "bad name!",
          subjects: ["orders.*"],
        }),
      (err: unknown) => err instanceof ActionValidationError,
    );
    await assert.rejects(
      async () => {
        for await (const _ev of caller.subjects.watch({ subject: "   " })) {
          // should fail before yielding
        }
      },
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );
  });
});
