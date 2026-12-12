import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createTestServer,
  type TestActionContextOverrides,
} from "@moonrake/plugin/test";
import { GenericContainer, Wait } from "testcontainers";
import { plugin } from "./plugin.ts";

interface BuildNatsContextArgs {
  readonly host: string;
  readonly port: number;
  readonly monitorPort: number;
  readonly token: string;
}

interface WaitForSubjectSubscriptionArgs {
  readonly monitorUrl: string;
  readonly subject: string;
  readonly expected: boolean;
  readonly timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildNatsContext(
  args: BuildNatsContextArgs,
): TestActionContextOverrides {
  const portStr = String(args.port);
  return {
    project: "acme",
    environment: "integration",
    namespace: "acme-integration",
    component: "events-bus",
    componentType: "nats",
    actor: { user: "ci@acme.io", groups: ["editors"] },
    settings: {
      version: "2.11",
      jetstreamEnabled: true,
      maxMemoryMb: 256,
      maxStorageGb: 10,
      storageSize: "10Gi",
      maxPayloadKb: 1024,
    },
    variables: {},
    outputs: {
      NATS_HOST: args.host,
      NATS_PORT: portStr,
      NATS_MONITOR_URL: `http://${args.host}:${String(args.monitorPort)}`,
      NATS_TOKEN: args.token,
      NATS_URL: `nats://${args.token}@${args.host}:${portStr}`,
    },
  };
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

describe("@moonrake/plugin-nats integration", () => {
  it("exercises JetStream streams, publishing, consumers, and live ConnectRPC subject watching against real NATS", async () => {
    const authToken = "integ-nats-token-123";
    const container = await new GenericContainer("nats:2-alpine")
      .withCommand(["-js", "-m", "8222", "--auth", authToken])
      .withExposedPorts(4222, 8222)
      .withWaitStrategy(Wait.forLogMessage("Server is ready"))
      .withStartupTimeout(120_000)
      .start();

    try {
      const host = container.getHost();
      const clientPort = container.getMappedPort(4222);
      const monitorPort = container.getMappedPort(8222);
      const monitorUrl = `http://${host}:${monitorPort}`;

      const testServer = await createTestServer(plugin, {
        token: "nats-integration-token",
        context: buildNatsContext({
          host,
          port: clientPort,
          monitorPort,
          token: authToken,
        }),
      });

      try {
        // 1. streams.create: create real JetStream stream on "orders.*"
        const created = await testServer.caller.streams.create({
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

        // 2. streams.list: verify "orders" stream is listed
        const listedBefore = await testServer.caller.streams.list();
        const ordersStream = listedBefore.streams.find(
          (s) => s.name === "orders",
        );
        assert.ok(ordersStream, "expected orders stream in streams.list");
        assert.deepEqual(ordersStream.subjects, ["orders.*"]);

        // 3. subjects.publish: publish real JSON payload to "orders.created"
        const orderPayload = JSON.stringify({
          orderId: "ord_1001",
          total: 4250,
          currency: "USD",
        });
        const published = await testServer.caller.subjects.publish({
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
        const listedAfter = await testServer.caller.streams.list();
        const updatedOrders = listedAfter.streams.find(
          (s) => s.name === "orders",
        );
        assert.ok(updatedOrders);
        assert.equal(updatedOrders.messages, 1);
        assert.ok(updatedOrders.bytes > 0);
        assert.equal(updatedOrders.lastSeq, 1);

        // 4. streams.consumers: verify JetStream consumer listing works cleanly
        const consumersRes = await testServer.caller.streams.consumers({
          stream: "orders",
        });
        assert.equal(consumersRes.stream, "orders");
        assert.deepEqual(consumersRes.consumers, []);

        // 5. subjects.watch over real ConnectRPC StreamAction
        const watchStream = testServer.caller.subjects.watch({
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
        await testServer.caller.subjects.publish({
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
      } finally {
        await testServer.close();
      }
    } finally {
      await container.stop();
    }
  });
});
