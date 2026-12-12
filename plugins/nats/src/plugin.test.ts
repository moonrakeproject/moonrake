import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type ActionHandlerContext,
  type AnyStreamingActionDefinition,
  type AnyUnaryActionDefinition,
  serializeManifest,
} from "@moonrake/plugin";
import {
  createPluginServer,
  PLUGIN_TOKEN_HEADER,
} from "@moonrake/plugin/server";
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
import { natsPlugin, plugin } from "./plugin.ts";

function createTestContext(
  overrides?: Partial<ActionHandlerContext>,
): ActionHandlerContext {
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
    signal: new AbortController().signal,
    ...overrides,
  };
}

function getUnaryAction(
  target: typeof plugin,
  actionId: string,
): AnyUnaryActionDefinition {
  const found = target.actions.find((a) => a.id === actionId);
  assert.ok(found, `Expected action "${actionId}" to exist`);
  assert.equal(found.streaming, false);
  return found;
}

function getStreamingAction(
  target: typeof plugin,
  actionId: string,
): AnyStreamingActionDefinition {
  const found = target.actions.find((a) => a.id === actionId);
  assert.ok(found, `Expected action "${actionId}" to exist`);
  assert.equal(found.streaming, true);
  return found;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = Object.getOwnPropertyDescriptor(value, key)?.value;
      if (entry !== undefined) {
        out[key] = canonicalize(entry);
      }
    }
    return out;
  }
  return value;
}

function encodeConnectEnvelope(payload: unknown): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const frame = new Uint8Array(5 + body.byteLength);
  frame[0] = 0;
  new DataView(frame.buffer).setUint32(1, body.byteLength, false);
  frame.set(body, 5);
  return frame;
}

function decodeConnectEnvelopes(
  buf: Uint8Array,
): { flags: number; body: unknown }[] {
  const frames: { flags: number; body: unknown }[] = [];
  const decoder = new TextDecoder();
  let offset = 0;
  while (offset + 5 <= buf.byteLength) {
    const flags = buf[offset] ?? 0;
    const len = new DataView(
      buf.buffer,
      buf.byteOffset + offset + 1,
      4,
    ).getUint32(0, false);
    offset += 5;
    if (offset + len > buf.byteLength) break;
    const slice = buf.subarray(offset, offset + len);
    offset += len;
    frames.push({
      flags,
      body: JSON.parse(decoder.decode(slice)),
    });
  }
  return frames;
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
  it("serializes a valid manifest with zero Kubernetes RBAC permissions", () => {
    const manifest = serializeManifest(plugin);

    assert.equal(manifest.name, "nats");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.declaredPermissions, undefined);
    assert.equal(manifest.componentTypes.length, 1);

    const st = manifest.componentTypes[0];
    assert.ok(st);
    assert.equal(st.id, "nats");
    assert.equal(st.schemaVersion, 1);
    assert.equal(st.chart, "charts/nats");

    assert.deepEqual(
      st.outputs.map((o) => o.name),
      ["NATS_HOST", "NATS_PORT", "NATS_USER", "NATS_PASSWORD", "NATS_URL"],
    );
    assert.equal(
      st.outputs.find((o) => o.name === "NATS_PASSWORD")?.sensitive,
      true,
    );
    assert.equal(
      st.outputs.find((o) => o.name === "NATS_URL")?.sensitive,
      true,
    );

    assert.deepEqual(
      manifest.actions.map((a) => a.id),
      [
        "list-streams",
        "list-consumers",
        "create-stream",
        "publish",
        "watch-subject",
      ],
    );
    assert.equal(
      manifest.actions.find((a) => a.id === "watch-subject")?.streaming,
      true,
    );
    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["streams"],
    );
  });

  it("keeps .moonrake/snapshots/nats.schema.json synchronized with settings", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const snapshotPath = join(
      here,
      "..",
      ".moonrake",
      "snapshots",
      "nats.schema.json",
    );
    const snapshot: unknown = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.ok(
      typeof snapshot === "object" && snapshot !== null && "schema" in snapshot,
    );
    const st = plugin.componentTypes[0];
    assert.ok(st);
    assert.deepEqual(
      canonicalize(Object.getOwnPropertyDescriptor(snapshot, "schema")?.value),
      canonicalize(st.settings.jsonSchema),
    );
  });

  it("executes list-streams, list-consumers, create-stream, and publish actions", async () => {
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
    const ctx = createTestContext();

    const listRes = await getUnaryAction(customPlugin, "list-streams").execute(
      ctx,
      {},
    );
    assert.deepEqual(listRes, { streams: [streams[0]] });

    const consumersRes = await getUnaryAction(
      customPlugin,
      "list-consumers",
    ).execute(ctx, { stream: "ORDERS" });
    assert.deepEqual(consumersRes, { stream: "ORDERS", consumers });

    const createdRes = await getUnaryAction(
      customPlugin,
      "create-stream",
    ).execute(ctx, {
      name: "AUDIT",
      subjects: ["audit.>"],
      retention: "limits",
      storage: "file",
    });
    assert.equal(
      Object.getOwnPropertyDescriptor(createdRes, "name")?.value,
      "AUDIT",
    );

    const publishRes = await getUnaryAction(customPlugin, "publish").execute(
      ctx,
      {
        subject: "orders.created",
        payload: '{"id":"ord_1"}',
        headers: { "x-trace-id": "abc-123" },
      },
    );
    assert.equal(
      Object.getOwnPropertyDescriptor(publishRes, "subject")?.value,
      "orders.created",
    );
    assert.equal(
      Object.getOwnPropertyDescriptor(publishRes, "bytes")?.value,
      14,
    );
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

  it("streams live messages via watch-subject and cleans up on abort signal", async () => {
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
    const ctx = createTestContext({ signal: controller.signal });
    const received: unknown[] = [];

    for await (const event of getStreamingAction(
      customPlugin,
      "watch-subject",
    ).executeStream(ctx, { subject: "orders.>" })) {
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

  it("serves watch-subject over ConnectRPC StreamAction via createPluginServer", async () => {
    const token = "nats-test-token";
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

    const server = createPluginServer({ plugin: customPlugin, token });
    const addr = await server.listen(0);

    try {
      const requestBytes = encodeConnectEnvelope({
        action: "watch-subject",
        payloadJson: JSON.stringify({ subject: "orders.>" }),
        context: {
          project: "acme",
          environment: "prod",
          namespace: "acme-prod",
          component: "events-bus",
          componentType: "nats",
          outputs: {
            NATS_URL: "nats://nats:secret@events-bus.acme-prod.svc:4222",
          },
        },
      });

      const response = await fetch(
        `${addr.url}/moonrake.plugin.v1.PluginService/StreamAction`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/connect+json",
            "Connect-Protocol-Version": "1",
            [PLUGIN_TOKEN_HEADER]: token,
          },
          body: Buffer.from(requestBytes),
        },
      );

      assert.equal(response.status, 200);
      const rawBuf = new Uint8Array(await response.arrayBuffer());
      const envelopes = decodeConnectEnvelopes(rawBuf);

      const dataFrames = envelopes.filter((e) => e.flags === 0);
      assert.equal(dataFrames.length, 1);
      const firstBody = dataFrames[0]?.body;
      assert.ok(typeof firstBody === "object" && firstBody !== null);
      assert.equal(
        Object.getOwnPropertyDescriptor(firstBody, "event")?.value,
        "message",
      );
      const dataJson = Object.getOwnPropertyDescriptor(
        firstBody,
        "dataJson",
      )?.value;
      assert.equal(typeof dataJson, "string");
      assert.deepEqual(JSON.parse(String(dataJson)), sampleMessage);
      assert.equal(closed, true);
    } finally {
      await server.close();
    }
  });
});
