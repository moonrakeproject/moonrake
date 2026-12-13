import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActionValidationError, PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

describe("@moonrake/plugins (nats)", () => {
  const t = testPlugin(plugin);

  it("exposes nats panels and actions in the unified manifest", () => {
    const manifest = t.validate({ uiEntry: "entry.js" });
    assert.equal(manifest.name, "moonrake");
    assert.deepEqual(
      manifest.panels
        .filter((p) => p.componentTypes.includes("nats"))
        .map((p) => p.id),
      ["streams"],
    );
    assert.deepEqual(
      manifest.actions.filter((a) => a.id.startsWith("nats-")).map((a) => a.id),
      [
        "nats-streams-list",
        "nats-streams-consumers",
        "nats-streams-create",
        "nats-subjects-publish",
        "nats-subjects-watch",
      ],
    );
    assert.equal(
      manifest.actions.find((a) => a.id === "nats-subjects-watch")?.streaming,
      true,
    );
  });

  it("renders nats.conf, jetstream volume, probes, and outputs for jetstreamEnabled true vs false", () => {
    const jsOn = t
      .component("nats", {
        jetstreamEnabled: true,
        maxMemoryMb: 512,
        maxStorageGb: 20,
        storageSize: "25Gi",
      })
      .with({
        project: "acme",
        environment: "prod",
        namespace: "acme-prod",
        component: "events-bus",
      });

    const token = jsOn.secrets["token"];
    assert.ok(token && token.length === 32);
    assert.equal(jsOn.workload.image, "nats:2.11-alpine");
    assert.deepEqual(jsOn.workload.args, ["-c", "/etc/nats/nats.conf"]);
    assert.equal(jsOn.workload.files.length, 1);
    const conf = jsOn.workload.files[0];
    assert.ok(conf);
    assert.equal(conf.path, "/etc/nats/nats.conf");
    assert.equal(conf.secret, true);
    assert.ok(conf.content.includes(`token: "${token}"`));
    assert.ok(conf.content.includes("jetstream {"));
    assert.ok(conf.content.includes("max_mem: 512M"));
    assert.ok(conf.content.includes("max_file: 20G"));
    assert.equal(jsOn.workload.volumes.length, 1);
    assert.equal(jsOn.workload.volumes[0]?.mountPath, "/data/jetstream");
    assert.equal(jsOn.workload.volumes[0]?.size, "25Gi");
    assert.deepEqual(jsOn.workload.probes.readiness?.httpGet, {
      path: "/healthz",
      port: 8222,
    });
    assert.equal(jsOn.outputs.NATS_HOST, "events-bus.acme-prod.svc");
    assert.equal(jsOn.outputs.NATS_PORT, "4222");
    assert.equal(
      jsOn.outputs.NATS_MONITOR_URL,
      "http://events-bus.acme-prod.svc:8222",
    );
    assert.equal(jsOn.outputs.NATS_TOKEN, token);
    assert.equal(
      jsOn.outputs.NATS_URL,
      `nats://${token}@events-bus.acme-prod.svc:4222`,
    );

    const jsOff = t.component("nats", {
      jetstreamEnabled: false,
      maxPayloadKb: 2048,
    });
    const offConf = jsOff.workload.files[0];
    assert.ok(offConf);
    assert.ok(offConf.content.includes("max_payload: 2048KB"));
    assert.equal(offConf.content.includes("jetstream {"), false);
    assert.equal(jsOff.workload.volumes.length, 0);
  });

  it("enforces role-based panel visibility and RBAC action permissions", async () => {
    const bus = t.component("nats").with({ component: "events-bus" });

    const viewer = bus.with({ role: "viewer" });
    assert.deepEqual(viewer.visiblePanels(), ["streams"]);
    await assert.rejects(
      () =>
        viewer.actions.nats.streams.create({
          name: "orders",
          subjects: ["orders.*"],
        }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        viewer.actions.nats.subjects.publish({
          subject: "orders.created",
          payload: "ok",
        }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const none = bus.with({ role: "none" });
    assert.deepEqual(none.visiblePanels(), []);
    await assert.rejects(
      () => none.actions.nats.streams.list(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    assert.deepEqual(
      bus.with({ allow: ["nats.subjects.publish"] }).visiblePanels(),
      [],
    );
    assert.deepEqual(
      bus.with({ allow: ["nats.streams.list"] }).visiblePanels(),
      ["streams"],
    );
  });

  it("enforces JetStream-disabled precondition and input validation without opening a connection", async () => {
    const jsDisabled = t
      .component("nats", { jetstreamEnabled: false })
      .with({ component: "events-bus" });

    await assert.rejects(
      () => jsDisabled.actions.nats.streams.list(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );

    const helmJsDisabled = t.component("nats").with({
      component: "events-bus",
      provider: "helm",
      settings: { version: "2.15.3", replicas: 3, jetstreamEnabled: false },
    });

    await assert.rejects(
      () => helmJsDisabled.actions.nats.streams.list(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
    await assert.rejects(
      () => jsDisabled.actions.nats.streams.consumers({ stream: "orders" }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
    await assert.rejects(
      () =>
        jsDisabled.actions.nats.streams.create({
          name: "orders",
          subjects: ["orders.*"],
        }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );

    const bus = t.component("nats").with({ component: "events-bus" });

    await assert.rejects(
      () =>
        bus.actions.nats.subjects.publish({ subject: "   ", payload: "hello" }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );
    await assert.rejects(
      () =>
        bus.actions.nats.streams.create({
          name: "EMPTY",
          subjects: ["   "],
        }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );
    await assert.rejects(
      () =>
        bus.actions.nats.streams.create({
          name: "bad name!",
          subjects: ["orders.*"],
        }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );
    await assert.rejects(
      async () => {
        for await (const _ev of bus.actions.nats.subjects.watch({
          subject: "   ",
        })) {
          // should fail before yielding
        }
      },
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );
  });
});
