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
import { nats } from "./components/nats/index.ts";
import { natsSettings } from "./components/nats/settings.ts";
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
      NATS_MONITOR_URL: "http://events-bus.acme-prod.svc:8222",
      NATS_TOKEN: "secret-token",
      NATS_URL: "nats://secret-token@events-bus.acme-prod.svc:4222",
    },
    ...overrides,
  };
}

describe("@moonrake/plugin-nats", () => {
  it("serializes a valid manifest with declarative workload, outputs, and zero capabilities", () => {
    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
      uiEntry: "entry.js",
    });

    assert.equal(manifest.name, "nats");
    assert.equal(manifest.version, "0.1.0");
    assert.deepEqual(manifest.backend, {
      image: "ghcr.io/moonrakeproject/plugin-nats-backend:0.1.0",
      port: 8080,
      healthPath: "/healthz",
    });
    assert.equal(manifest.capabilities, undefined);
    assert.equal(manifest.componentTypes.length, 1);

    const ct = manifest.componentTypes[0];
    assert.ok(ct);
    assert.equal(ct.id, "nats");
    assert.equal(ct.icon, "radio");
    assert.equal(ct.schemaVersion, 1);
    assert.equal(ct.workload.kind, "stateful");
    assert.equal(ct.workload.image, "nats:{{ .settings.version }}-alpine");
    assert.deepEqual(ct.workload.ports, [
      { name: "client", port: 4222 },
      { name: "monitor", port: 8222 },
    ]);
    assert.deepEqual(ct.workload.secrets, {
      token: { generate: "alphanumeric", length: 32 },
    });
    assert.deepEqual(ct.workload.args, ["-c", "/etc/nats/nats.conf"]);
    assert.equal(ct.workload.files?.length, 1);
    assert.equal(ct.workload.files?.[0]?.path, "/etc/nats/nats.conf");
    assert.equal(ct.workload.files?.[0]?.secret, true);
    assert.ok(
      ct.workload.files?.[0]?.content.includes('token: "{{ .secrets.token }}"'),
    );
    assert.ok(ct.workload.files?.[0]?.content.includes("jetstream {"));
    assert.deepEqual(ct.workload.volumes, [
      {
        name: "jetstream",
        mountPath: "/data/jetstream",
        size: "{{ .settings.storageSize }}",
        when: ".jetstreamEnabled",
      },
    ]);
    assert.deepEqual(ct.workload.probes?.readiness?.httpGet, {
      path: "/healthz",
      port: "monitor",
    });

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
      ["NATS_HOST", "NATS_PORT", "NATS_MONITOR_URL", "NATS_TOKEN", "NATS_URL"],
    );
    assert.equal(
      ct.outputs.find((o) => o.name === "NATS_HOST")?.value,
      "{{ .service.host }}",
    );
    assert.equal(
      ct.outputs.find((o) => o.name === "NATS_PORT")?.value,
      "{{ .service.port.client }}",
    );
    assert.equal(
      ct.outputs.find((o) => o.name === "NATS_MONITOR_URL")?.value,
      "http://{{ .outputs.NATS_HOST }}:{{ .service.port.monitor }}",
    );
    assert.equal(
      ct.outputs.find((o) => o.name === "NATS_TOKEN")?.sensitive,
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
