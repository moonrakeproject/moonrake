import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

interface WaitForSubjectSubscriptionArgs {
  readonly monitorUrl: string;
  readonly subject: string;
  readonly expected: boolean;
  readonly timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function hasActiveSubscription(
  monitorUrl: string,
  subject: string,
): Promise<boolean> {
  const res = await fetch(`${monitorUrl}/subsz?subs=1`);
  if (!res.ok) {
    return false;
  }
  const body: unknown = await res.json();
  if (!isRecord(body) || !Array.isArray(body["subscriptions_list"])) {
    return false;
  }
  for (const entry of body["subscriptions_list"]) {
    if (isRecord(entry) && entry["subject"] === subject) {
      return true;
    }
  }
  return false;
}

async function waitForSubjectSubscription(
  args: WaitForSubjectSubscriptionArgs,
): Promise<void> {
  const deadline = Date.now() + (args.timeoutMs ?? 10_000);
  while (Date.now() < deadline) {
    const active = await hasActiveSubscription(args.monitorUrl, args.subject);
    if (active === args.expected) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `Timed out waiting for subject "${args.subject}" subscription state=${String(args.expected)}`,
  );
}

describe("@moonrake/plugins (nats) integration", () => {
  const t = testPlugin(plugin);

  it("exercises JetStream streams, publishing, consumers, live ConnectRPC subject watching, and auth errors against real NATS", async () => {
    await using bus = await t
      .component("nats")
      .with({
        project: "acme",
        environment: "integration",
        namespace: "acme-integration",
        component: "events-bus",
        actor: { user: "ci@acme.io", groups: ["editors"] },
      })
      .start({ startupTimeoutMs: 120_000 });

    const monitorUrl = bus.outputs.NATS_MONITOR_URL;

    // 1. nats.streams.create: create real JetStream stream on "orders.*"
    const created = await bus.actions.nats.streams.create({
      name: "orders",
      subjects: ["orders.*"],
      retention: "limits",
      storage: "file",
    });
    assert.equal(created.name, "orders");
    assert.deepEqual(created.subjects, ["orders.*"]);
    assert.equal(created.retention, "limits");
    assert.equal(created.storage, "file");
    assert.equal(created.messages, 0);

    // 2. nats.streams.list: verify "orders" stream is listed
    const listedBefore = await bus.actions.nats.streams.list();
    const ordersStream = listedBefore.streams.find((s) => s.name === "orders");
    assert.ok(ordersStream, "expected orders stream in streams.list");
    assert.deepEqual(ordersStream.subjects, ["orders.*"]);

    // 3. nats.subjects.publish: publish real JSON payload to "orders.created"
    const orderPayload = JSON.stringify({
      orderId: "ord_1001",
      total: 4250,
      currency: "USD",
    });
    const published = await bus.actions.nats.subjects.publish({
      subject: "orders.created",
      payload: orderPayload,
      headers: { "x-source": "integration-test" },
    });
    assert.equal(published.subject, "orders.created");
    assert.equal(
      published.bytes,
      new TextEncoder().encode(orderPayload).byteLength,
    );
    assert.ok(published.publishedAt.length > 0);

    // Confirm JetStream persisted the published message in "orders"
    const listedAfter = await bus.actions.nats.streams.list();
    const updatedOrders = listedAfter.streams.find((s) => s.name === "orders");
    assert.ok(updatedOrders);
    assert.equal(updatedOrders.messages, 1);
    assert.ok(updatedOrders.bytes > 0);
    assert.equal(updatedOrders.lastSeq, 1);

    // 4. nats.streams.consumers: verify JetStream consumer listing works cleanly
    const consumersRes = await bus.actions.nats.streams.consumers({
      stream: "orders",
    });
    assert.equal(consumersRes.stream, "orders");
    assert.deepEqual(consumersRes.consumers, []);

    // 5. nats.subjects.watch over real ConnectRPC StreamAction
    const watchStream = bus.actions.nats.subjects.watch({
      subject: "events.*",
    });
    const watchIterator = watchStream[Symbol.asyncIterator]();
    const firstEventPromise = watchIterator.next();

    await waitForSubjectSubscription({
      monitorUrl,
      subject: "events.*",
      expected: true,
    });

    const pingPayload = JSON.stringify({ ok: true, seq: 1 });
    await bus.actions.nats.subjects.publish({
      subject: "events.ping",
      payload: pingPayload,
      headers: { "x-trace-id": "trace-42" },
    });

    const firstResult = await firstEventPromise;
    assert.equal(firstResult.done, false);
    assert.equal(firstResult.value.event, "message");
    assert.ok(firstResult.value.data !== undefined);
    assert.equal(firstResult.value.data.subject, "events.ping");
    assert.equal(firstResult.value.data.payload, pingPayload);
    assert.equal(firstResult.value.data.headers["x-trace-id"], "trace-42");
    assert.ok(firstResult.value.data.timestamp.length > 0);

    // Abort/close the ConnectRPC stream cleanly and verify NATS unsubscribes
    await watchIterator.return?.();
    await waitForSubjectSubscription({
      monitorUrl,
      subject: "events.*",
      expected: false,
    });

    // 6. Wrong token maps to PluginError("UNAUTHORIZED") over ConnectRPC
    const badAuth = bus.with({
      outputs: { NATS_TOKEN: "definitely-wrong-token" },
    });
    await assert.rejects(
      () => badAuth.actions.nats.streams.list(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "UNAUTHORIZED",
    );
  });
});
