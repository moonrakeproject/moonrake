import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createCanProxy,
  PluginError,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import {
  createTestCaller,
  createTestServer,
  type TestActionContextOverrides,
} from "@moonrake/plugin/test";
import { nats, natsSettings } from "./component.ts";
import type {
  CreateNatsStreamArgs,
  NatsClient,
  NatsConnectionConfig,
  NatsConsumerSummary,
  NatsReceivedMessage,
  NatsStreamSummary,
  NatsSubscriptionHandle,
  PublishNatsMessageArgs,
} from "./nats_client.ts";
import panels from "./panels.ts";
import { natsPlugin, plugin } from "./plugin.ts";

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
    settings: {
      version: "2.11",
      jetstreamEnabled: true,
      maxMemoryMb: 256,
      maxStorageGb: 10,
      storageSize: "10Gi",
      maxPayloadKb: 1024,
      username: "nats",
    },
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

function createFakeSubscription(
  messages: readonly NatsReceivedMessage[],
  opts?: {
    readonly keepOpenUntilUnsubscribe?: boolean;
    readonly onUnsubscribe?: () => void;
  },
): NatsSubscriptionHandle {
  let unsubscribed = false;
  let releaseWait: (() => void) | undefined;

  const unsubscribe = (): void => {
    if (!unsubscribed) {
      unsubscribed = true;
      opts?.onUnsubscribe?.();
      releaseWait?.();
    }
  };

  const iterator = async function* (): AsyncGenerator<NatsReceivedMessage> {
    for (const msg of messages) {
      if (unsubscribed) return;
      yield msg;
    }
    if (opts?.keepOpenUntilUnsubscribe && !unsubscribed) {
      await new Promise<void>((resolve) => {
        releaseWait = resolve;
      });
    }
  };

  return {
    unsubscribe,
    [Symbol.asyncIterator]: iterator,
  };
}

describe("@moonrake/plugin-nats", () => {
  it("serializes a valid manifest with compiled settings schema and zero Kubernetes RBAC permissions", () => {
    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
    });

    assert.equal(manifest.name, "nats");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.declaredPermissions, undefined);
    assert.equal(manifest.componentTypes.length, 1);

    const ct = manifest.componentTypes[0];
    assert.ok(ct);
    assert.equal(ct.id, "nats");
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
    assert.equal(storageProp["x-moonrake"]?.placeholder, undefined);
    assert.equal(storageProp["x-moonrake"]?.widget, undefined);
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

  it("executes streams and subjects actions through connection middleware via createTestCaller", async () => {
    const streams: NatsStreamSummary[] = [
      {
        name: "ORDERS",
        subjects: ["orders.>"],
        messages: 120,
        bytes: 48200,
        consumers: 1,
        retention: "limits",
        storage: "file",
        firstSeq: 1,
        lastSeq: 120,
        created: "2026-04-01T10:00:00Z",
      },
    ];
    const consumers: NatsConsumerSummary[] = [
      {
        name: "billing-worker",
        stream: "ORDERS",
        durableName: "billing-worker",
        filterSubject: "orders.created",
        ackPolicy: "explicit",
        deliverPolicy: "all",
        numPending: 3,
        numAckPending: 1,
        numRedelivered: 0,
        created: "2026-04-01T10:05:00Z",
      },
    ];
    const published: PublishNatsMessageArgs[] = [];
    const connectedConfigs: NatsConnectionConfig[] = [];
    let closeCount = 0;

    const fakeClient: NatsClient = {
      async listStreams() {
        return streams;
      },
      async listConsumers(streamName) {
        return consumers.filter((c) => c.stream === streamName);
      },
      async createStream(args: CreateNatsStreamArgs) {
        const created: NatsStreamSummary = {
          name: args.name,
          subjects: [...args.subjects],
          messages: 0,
          bytes: 0,
          consumers: 0,
          retention: args.retention,
          storage: args.storage,
          firstSeq: 0,
          lastSeq: 0,
          created: "2026-04-01T12:00:00Z",
        };
        streams.push(created);
        return created;
      },
      async publish(args: PublishNatsMessageArgs) {
        published.push(args);
        return { bytes: new TextEncoder().encode(args.payload).byteLength };
      },
      subscribe() {
        return createFakeSubscription([]);
      },
      async close() {
        closeCount += 1;
      },
    };

    const customPlugin = natsPlugin.create({
      connector: {
        async connect(cfg) {
          connectedConfigs.push(cfg);
          return fakeClient;
        },
      },
    });
    const caller = createTestCaller(customPlugin, createTestContextOverrides());

    const listRes = await caller.streams.list();
    assert.deepEqual(listRes, { streams: [streams[0]] });

    const consumersRes = await caller.streams.consumers({ stream: "ORDERS" });
    assert.deepEqual(consumersRes, { stream: "ORDERS", consumers });

    const createdRes = await caller.streams.create({
      name: "AUDIT",
      subjects: ["audit.>"],
      retention: "limits",
      storage: "file",
    });
    assert.equal(createdRes.name, "AUDIT");

    const publishRes = await caller.subjects.publish({
      subject: "orders.created",
      payload: '{"id":"ord_1"}',
      headers: { "x-trace-id": "abc-123" },
    });
    assert.equal(publishRes.subject, "orders.created");
    assert.equal(publishRes.bytes, 14);
    assert.deepEqual(published[0], {
      subject: "orders.created",
      payload: '{"id":"ord_1"}',
      headers: { "x-trace-id": "abc-123" },
    });

    assert.equal(closeCount, 4);
    assert.deepEqual(connectedConfigs[0], {
      server: "nats://events-bus.acme-prod.svc:4222",
      user: "nats",
      password: "secret",
    });
  });

  it("throws typed PluginError when JetStream is disabled or input subjects are blank", async () => {
    let connectCalls = 0;
    const customPlugin = natsPlugin.create({
      connector: {
        async connect() {
          connectCalls += 1;
          return {
            async listStreams() {
              return [];
            },
            async listConsumers() {
              return [];
            },
            async createStream() {
              throw new Error("should not be reached");
            },
            async publish() {
              return { bytes: 0 };
            },
            subscribe() {
              return createFakeSubscription([]);
            },
            async close() {},
          };
        },
      },
    });

    const jsDisabledCaller = createTestCaller(
      customPlugin,
      createTestContextOverrides({
        settings: {
          version: "2.11",
          jetstreamEnabled: false,
          maxMemoryMb: 256,
          maxStorageGb: 10,
          storageSize: "10Gi",
          maxPayloadKb: 1024,
          username: "nats",
        },
      }),
    );

    await assert.rejects(
      () => jsDisabledCaller.streams.list(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
    assert.equal(connectCalls, 0);

    const caller = createTestCaller(customPlugin, createTestContextOverrides());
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

    assert.equal(nats.displayName, "NATS");
  });

  it("streams live messages via subjects.watch and cleans up subscription and connection on abort", async () => {
    let unsubscribed = false;
    let closed = false;
    let watchedPattern = "";

    const sampleMessages: NatsReceivedMessage[] = [
      {
        subject: "orders.created",
        payload: '{"id":"ord_1"}',
        headers: { "x-source": "checkout" },
        timestamp: "2026-04-01T12:00:01Z",
      },
      {
        subject: "orders.paid",
        payload: '{"id":"ord_1","paid":true}',
        headers: {},
        timestamp: "2026-04-01T12:00:02Z",
      },
    ];

    const customPlugin = natsPlugin.create({
      connector: {
        async connect() {
          return {
            async listStreams() {
              return [];
            },
            async listConsumers() {
              return [];
            },
            async createStream() {
              throw new Error("not used");
            },
            async publish() {
              return { bytes: 0 };
            },
            subscribe(subject: string) {
              watchedPattern = subject;
              return createFakeSubscription(sampleMessages, {
                keepOpenUntilUnsubscribe: true,
                onUnsubscribe: () => {
                  unsubscribed = true;
                },
              });
            },
            async close() {
              closed = true;
            },
          };
        },
      },
    });

    const controller = new AbortController();
    const caller = createTestCaller(
      customPlugin,
      createTestContextOverrides({ signal: controller.signal }),
    );
    const received: unknown[] = [];

    for await (const event of caller.subjects.watch({ subject: "orders.>" })) {
      received.push(event);
      if (received.length === 2) {
        controller.abort();
      }
    }

    assert.equal(watchedPattern, "orders.>");
    assert.equal(unsubscribed, true);
    assert.equal(closed, true);
    assert.deepEqual(received, [
      { event: "message", data: sampleMessages[0], binaryChunk: undefined },
      { event: "message", data: sampleMessages[1], binaryChunk: undefined },
    ]);
  });

  it("serves subjects.watch over ConnectRPC StreamAction via createTestServer", async () => {
    const sampleMessage: NatsReceivedMessage = {
      subject: "orders.shipped",
      payload: '{"tracking":"1Z999"}',
      headers: { "x-carrier": "ups" },
      timestamp: "2026-04-01T12:30:00Z",
    };
    let closed = false;

    const customPlugin = natsPlugin.create({
      connector: {
        async connect() {
          return {
            async listStreams() {
              return [];
            },
            async listConsumers() {
              return [];
            },
            async createStream() {
              throw new Error("not used");
            },
            async publish() {
              return { bytes: 0 };
            },
            subscribe() {
              return createFakeSubscription([sampleMessage]);
            },
            async close() {
              closed = true;
            },
          };
        },
      },
    });

    const testServer = await createTestServer(customPlugin, {
      token: "nats-test-token",
      context: createTestContextOverrides(),
    });

    try {
      const events: unknown[] = [];
      for await (const ev of testServer.caller.subjects.watch({
        subject: "orders.>",
      })) {
        events.push(ev);
      }

      assert.deepEqual(events, [{ event: "message", data: sampleMessage }]);
      assert.equal(closed, true);
    } finally {
      await testServer.close();
    }
  });
});
