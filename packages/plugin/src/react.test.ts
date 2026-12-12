import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type InvokeActionBridgeArgs,
  PluginProvider,
  type PluginRuntimeBridge,
  type PluginStreamEvent,
  type StreamActionBridgeArgs,
  type UseActionResult,
  type UseComponentResult,
  type UseStreamActionResult,
  useAction,
  useCanAction,
  useComponent,
  useStreamAction,
} from "../dist/react.js";

function createTestBridge(
  overrides?: Partial<PluginRuntimeBridge>,
): PluginRuntimeBridge {
  return {
    project: { name: "acme", displayName: "Acme Corp" },
    environment: { name: "production", namespace: "acme-production" },
    component: {
      name: "orders-db",
      componentType: "database",
      plugin: "postgres",
      status: "Ready",
      settings: { version: "16", replicas: 2 },
      outputs: [
        { name: "host", description: "Database host", value: "orders-db.svc" },
        { name: "password", sensitive: true },
      ],
    },
    capabilities: { actions: { query: true, backup: true, drop: false } },
    invokeAction: async ({ actionId, payload }: InvokeActionBridgeArgs) => ({
      actionId,
      payload,
      ok: true,
    }),
    async *streamAction({
      actionId,
      payload,
      signal,
    }: StreamActionBridgeArgs): AsyncIterable<PluginStreamEvent<unknown>> {
      yield { event: "started", data: { actionId, payload } };
      if (signal?.aborted) return;
      yield {
        event: "chunk",
        binaryChunk: new TextEncoder().encode("row-1\n"),
      };
      if (signal?.aborted) return;
      yield { event: "done", data: { count: 1 } };
    },
    ...overrides,
  };
}

function ComponentAndCapabilitiesPanel({
  onCapture,
}: {
  readonly onCapture: (result: {
    readonly component: UseComponentResult;
    readonly canQuery: boolean;
    readonly canDrop: boolean;
    readonly canMissing: boolean;
  }) => void;
}) {
  const component = useComponent();
  const canQuery = useCanAction("query");
  const canDrop = useCanAction("drop");
  const canMissing = useCanAction("unknown");
  onCapture({ component, canQuery, canDrop, canMissing });
  return React.createElement(
    "div",
    null,
    `${component.project.name}/${component.environment.name}/${component.component.name}`,
  );
}

function ArrayCapabilitiesPanel({
  onCapture,
}: {
  readonly onCapture: (result: {
    readonly canQuery: boolean;
    readonly canDelete: boolean;
  }) => void;
}) {
  const canQuery = useCanAction("query");
  const canDelete = useCanAction("delete");
  onCapture({ canQuery, canDelete });
  return React.createElement("span", null, useComponent().component.name);
}

function OrphanPanel() {
  useComponent();
  return null;
}

function ActionPanel({
  onCapture,
}: {
  readonly onCapture: (result: {
    readonly queryHook: UseActionResult<{ sql: string }, { rows: number }>;
    readonly failHook: UseActionResult<unknown, unknown>;
  }) => void;
}) {
  const queryHook = useAction<{ sql: string }, { rows: number }>("query", {
    parse: (raw) => {
      if (
        typeof raw === "object" &&
        raw !== null &&
        "rows" in raw &&
        typeof raw.rows === "number"
      ) {
        return { rows: raw.rows };
      }
      throw new Error("unexpected shape");
    },
  });
  const failHook = useAction("fail");
  onCapture({ queryHook, failHook });
  return null;
}

function StreamPanel({
  onCapture,
}: {
  readonly onCapture: (
    hook: UseStreamActionResult<{ format: string }, unknown>,
  ) => void;
}) {
  const streamHook = useStreamAction<{ format: string }>("backup");
  onCapture(streamHook);
  return null;
}

describe("@moonrake/plugin/react hooks", () => {
  it("provides component metadata, settings, outputs, project, environment, and capabilities", () => {
    const bridge = createTestBridge();
    let captured:
      | {
          readonly component: UseComponentResult;
          readonly canQuery: boolean;
          readonly canDrop: boolean;
          readonly canMissing: boolean;
        }
      | undefined;

    const html = renderToStaticMarkup(
      React.createElement(
        PluginProvider,
        { bridge },
        React.createElement(ComponentAndCapabilitiesPanel, {
          onCapture: (result) => {
            captured = result;
          },
        }),
      ),
    );

    assert.equal(html, "<div>acme/production/orders-db</div>");
    assert.ok(captured);
    assert.deepEqual(captured.component.settings, {
      version: "16",
      replicas: 2,
    });
    assert.equal(captured.component.outputs.length, 2);
    assert.equal(captured.component.environment.namespace, "acme-production");
    assert.equal(captured.canQuery, true);
    assert.equal(captured.canDrop, false);
    assert.equal(captured.canMissing, false);
  });

  it("supports direct props on PluginProvider and array-form capabilities", () => {
    const bridge = createTestBridge({
      capabilities: ["query", "backup"],
    });
    let captured:
      | { readonly canQuery: boolean; readonly canDelete: boolean }
      | undefined;

    const html = renderToStaticMarkup(
      React.createElement(
        PluginProvider,
        {
          component: bridge.component,
          environment: bridge.environment,
          project: bridge.project,
          capabilities: bridge.capabilities,
          invokeAction: bridge.invokeAction,
          streamAction: bridge.streamAction,
        },
        React.createElement(ArrayCapabilitiesPanel, {
          onCapture: (result) => {
            captured = result;
          },
        }),
      ),
    );

    assert.equal(html, "<span>orders-db</span>");
    assert.ok(captured);
    assert.equal(captured.canQuery, true);
    assert.equal(captured.canDelete, false);
  });

  it("throws a helpful error when hooks are used outside PluginProvider", () => {
    assert.throws(
      () => renderToStaticMarkup(React.createElement(OrphanPanel)),
      /PluginProvider/,
    );
  });

  it("invokes actions via useAction and propagates payload, parse, and errors", async () => {
    const calls: InvokeActionBridgeArgs[] = [];
    const bridge = createTestBridge({
      invokeAction: async (args) => {
        calls.push(args);
        if (args.actionId === "fail") {
          throw new Error("boom");
        }
        return { rows: 3 };
      },
    });

    let captured:
      | {
          readonly queryHook: UseActionResult<
            { sql: string },
            { rows: number }
          >;
          readonly failHook: UseActionResult<unknown, unknown>;
        }
      | undefined;

    renderToStaticMarkup(
      React.createElement(
        PluginProvider,
        { bridge },
        React.createElement(ActionPanel, {
          onCapture: (result) => {
            captured = result;
          },
        }),
      ),
    );

    assert.ok(captured);
    const { queryHook, failHook } = captured;
    assert.equal(queryHook.isLoading, false);
    assert.equal(queryHook.data, undefined);
    assert.equal(queryHook.error, null);

    const result = await queryHook.run({ sql: "SELECT 1" });
    assert.deepEqual(result, { rows: 3 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.actionId, "query");
    assert.deepEqual(calls[0]?.payload, { sql: "SELECT 1" });
    assert.ok(calls[0]?.signal instanceof AbortSignal);

    queryHook.reset();
    await assert.rejects(() => failHook.run(), /boom/);
  });

  it("streams events via useStreamAction and aborts on stop()", async () => {
    let observedSignal: AbortSignal | undefined;
    let resolveGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });

    const bridge = createTestBridge({
      async *streamAction(args) {
        observedSignal = args.signal;
        yield { event: "first", data: { step: 1 } };
        await gate;
        if (args.signal?.aborted) return;
        yield { event: "second", data: { step: 2 } };
      },
    });

    let streamHook:
      | UseStreamActionResult<{ format: string }, unknown>
      | undefined;

    renderToStaticMarkup(
      React.createElement(
        PluginProvider,
        { bridge },
        React.createElement(StreamPanel, {
          onCapture: (hook) => {
            streamHook = hook;
          },
        }),
      ),
    );

    assert.ok(streamHook);
    assert.deepEqual(streamHook.events, []);
    assert.equal(streamHook.isStreaming, false);
    assert.equal(streamHook.error, null);

    const running = streamHook.start({ format: "sql" });
    await Promise.resolve();
    assert.ok(observedSignal instanceof AbortSignal);
    assert.equal(observedSignal.aborted, false);

    streamHook.stop();
    assert.equal(observedSignal.aborted, true);

    resolveGate?.();
    await running;
    streamHook.clear();
  });
});
