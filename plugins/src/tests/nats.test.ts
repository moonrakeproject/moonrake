import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { describe, it } from "node:test";
import { ActionValidationError, PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import {
  type NatsConnectionLike,
  type NatsMessageLike,
  type NatsSubscriptionLike,
  type WatchMessageEvent,
  watchSubject,
} from "../actions/nats/subjects/watch.ts";
import plugin from "../plugin.ts";

class FakeNatsSubscription implements NatsSubscriptionLike {
  unsubscribeCalls = 0;
  iteratorStarted = false;
  private readonly queue: NatsMessageLike[] = [];
  private closed = false;
  private pendingResolve:
    | ((result: IteratorResult<NatsMessageLike>) => void)
    | undefined;

  push(msg: NatsMessageLike): void {
    if (this.closed) {
      return;
    }
    if (this.pendingResolve !== undefined) {
      const resolve = this.pendingResolve;
      this.pendingResolve = undefined;
      resolve({ value: msg, done: false });
      return;
    }
    this.queue.push(msg);
  }

  unsubscribe(): void {
    this.unsubscribeCalls += 1;
    this.closed = true;
    if (this.pendingResolve !== undefined) {
      const resolve = this.pendingResolve;
      this.pendingResolve = undefined;
      resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<NatsMessageLike> {
    this.iteratorStarted = true;
    return {
      next: (): Promise<IteratorResult<NatsMessageLike>> => {
        const queued = this.queue.shift();
        if (queued !== undefined) {
          return Promise.resolve({ value: queued, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => {
          this.pendingResolve = resolve;
        });
      },
      return: (): Promise<IteratorResult<NatsMessageLike>> => {
        this.closed = true;
        if (this.pendingResolve !== undefined) {
          const resolve = this.pendingResolve;
          this.pendingResolve = undefined;
          resolve({ value: undefined, done: true });
        }
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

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

  it("watchSubject exits cleanly on pre-aborted signal without calling getNats or subscribe", async () => {
    const controller = new AbortController();
    controller.abort();

    let getNatsCalls = 0;
    let subscribeCalls = 0;

    const events: WatchMessageEvent[] = [];
    for await (const ev of watchSubject({
      subject: "orders.>",
      signal: controller.signal,
      getNats: async () => {
        getNatsCalls += 1;
        return {
          subscribe: () => {
            subscribeCalls += 1;
            return new FakeNatsSubscription();
          },
        };
      },
    })) {
      events.push(ev);
    }

    assert.equal(events.length, 0);
    assert.equal(getNatsCalls, 0);
    assert.equal(subscribeCalls, 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

  it("watchSubject exits immediately without subscribing if aborted while getNats is pending", async () => {
    const controller = new AbortController();
    let subscribeCalls = 0;
    let resolveNats: ((nc: NatsConnectionLike) => void) | undefined;

    const nc: NatsConnectionLike = {
      subscribe: () => {
        subscribeCalls += 1;
        return new FakeNatsSubscription();
      },
    };

    const events: WatchMessageEvent[] = [];
    const runPromise = (async () => {
      for await (const ev of watchSubject({
        subject: "orders.>",
        signal: controller.signal,
        getNats: () =>
          new Promise<NatsConnectionLike>((resolve) => {
            resolveNats = resolve;
          }),
      })) {
        events.push(ev);
      }
    })();

    // Wait one microtask so watchSubject is awaiting getNats().
    await Promise.resolve();
    assert.ok(resolveNats !== undefined);

    // Abort while getNats() is still connecting, then let getNats() resolve.
    controller.abort();
    resolveNats(nc);

    await runPromise;

    assert.equal(events.length, 0);
    assert.equal(subscribeCalls, 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

  it("watchSubject unsubscribes and removes abort listener immediately if aborted during subscribe", async () => {
    const controller = new AbortController();
    const sub = new FakeNatsSubscription();
    const subscribedSubjects: string[] = [];

    const events: WatchMessageEvent[] = [];
    for await (const ev of watchSubject({
      subject: "  orders.>  ",
      signal: controller.signal,
      getNats: async () => ({
        subscribe: (subject: string) => {
          subscribedSubjects.push(subject);
          // Abort before addEventListener runs so the "abort" event has already fired.
          controller.abort();
          return sub;
        },
      }),
    })) {
      events.push(ev);
    }

    assert.deepEqual(subscribedSubjects, ["orders.>"]);
    assert.equal(events.length, 0);
    assert.equal(sub.iteratorStarted, false);
    assert.equal(sub.unsubscribeCalls, 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

  it("watchSubject streams messages and cleans up subscription and abort listener on mid-stream abort", async () => {
    const controller = new AbortController();
    const sub = new FakeNatsSubscription();

    const iterator = watchSubject({
      subject: "events.*",
      signal: controller.signal,
      getNats: async () => ({
        subscribe: () => sub,
      }),
    });

    const firstPromise = iterator.next();
    // Allow getNats() and subscribe() to run.
    await Promise.resolve();
    assert.equal(getEventListeners(controller.signal, "abort").length, 1);

    sub.push({
      subject: "events.ping",
      data: new TextEncoder().encode('{"ok":true}'),
      headers: [
        ["x-trace-id", ["trace-1"]],
        ["x-tags", ["a", "b"]],
      ],
    });

    const first = await firstPromise;
    assert.equal(first.done, false);
    assert.equal(first.value.event, "message");
    assert.equal(first.value.data.subject, "events.ping");
    assert.equal(first.value.data.payload, '{"ok":true}');
    assert.deepEqual(first.value.data.headers, {
      "x-trace-id": "trace-1",
      "x-tags": "a, b",
    });
    assert.ok(first.value.data.timestamp.length > 0);

    // Block awaiting the next message, then abort mid-stream.
    const nextPromise = iterator.next();
    await Promise.resolve();
    assert.equal(getEventListeners(controller.signal, "abort").length, 1);

    controller.abort();
    const ended = await nextPromise;
    assert.equal(ended.done, true);
    assert.equal(sub.unsubscribeCalls, 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

  it("watchSubject unsubscribes and removes abort listener when consumer closes iterator early", async () => {
    const controller = new AbortController();
    const sub = new FakeNatsSubscription();

    const iterator = watchSubject({
      subject: "events.*",
      signal: controller.signal,
      getNats: async () => ({
        subscribe: () => sub,
      }),
    });

    const firstPromise = iterator.next();
    await Promise.resolve();
    assert.equal(getEventListeners(controller.signal, "abort").length, 1);

    sub.push({
      subject: "events.one",
      data: new TextEncoder().encode("hello"),
    });

    const first = await firstPromise;
    assert.equal(first.done, false);
    assert.equal(first.value.data.payload, "hello");
    assert.deepEqual(first.value.data.headers, {});

    const closed = await iterator.return(undefined);
    assert.equal(closed.done, true);
    assert.equal(sub.unsubscribeCalls, 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });
});
