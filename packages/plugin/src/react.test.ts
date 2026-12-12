import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { z } from "zod";
import { defineComponent, definePlugin } from "../dist/index.js";
import {
  createCanProxy,
  createClient,
  definePanels,
  type InvokeActionBridgeArgs,
  type PluginHostBridge,
  PluginPanelHostProvider,
  type PluginStreamEvent,
  type StreamActionBridgeArgs,
  type UseMutationResult,
  type UseQueryResult,
  type UseStreamResult,
} from "../dist/react.js";

const postgres = defineComponent({
  displayName: "PostgreSQL",
  workload: {
    kind: "stateful",
    image: "postgres:{{ .Settings.version }}-alpine",
  },
  settings: z.object({
    version: z.enum(["16", "17"]).default("16"),
    replicas: z.number().int().default(1),
  }),
  outputs: {
    host: "{{ .ServiceHost }}",
  },
});

const testPlugin = definePlugin({
  name: "postgres",
  version: "1.0.0",
  components: { postgres },
  actions: {
    sql: {
      listTables: postgres.query
        .output(z.object({ tables: z.array(z.string()) }))
        .handler(() => ({ tables: ["users"] })),
      query: postgres.mutation
        .input(z.object({ sql: z.string() }))
        .output(z.object({ rows: z.number() }))
        .handler(() => ({ rows: 3 })),
    },
    backups: {
      list: postgres.query
        .output(z.object({ items: z.array(z.string()) }))
        .handler(() => ({ items: [] })),
      tail: postgres.stream
        .input(z.object({ format: z.string() }))
        .handler(async function* () {
          yield { event: "started", data: { step: 1 } };
        }),
    },
  },
});

const api = createClient<typeof testPlugin>();

function createTestBridge(
  overrides?: Partial<PluginHostBridge>,
): PluginHostBridge {
  return {
    project: "acme",
    environment: "production",
    namespace: "acme-production",
    component: "orders-db",
    componentType: "postgres",
    settings: { version: "16", replicas: 2 },
    outputs: { host: "orders-db.svc" },
    variables: { PGDATABASE: "orders" },
    allowedActions: new Set(["sql-list-tables", "sql-query", "backups-tail"]),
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

function ComponentAndCanPanel({
  onCapture,
}: {
  readonly onCapture: (result: {
    readonly project: string;
    readonly environment: string;
    readonly namespace: string;
    readonly component: string;
    readonly componentType: string;
    readonly settings: Readonly<{ version: "16" | "17"; replicas: number }>;
    readonly outputs: Readonly<{ host: string }>;
    readonly variables: Readonly<Record<string, string>>;
    readonly canList: boolean;
    readonly canQuery: boolean;
    readonly canBackupsList: boolean;
  }) => void;
}) {
  const comp = api.useComponent();
  const canList = api.sql.listTables.useCan();
  const canQuery = api.sql.query.useCan();
  const canBackupsList = api.backups.list.useCan();
  onCapture({
    project: comp.project,
    environment: comp.environment,
    namespace: comp.namespace,
    component: comp.component,
    componentType: comp.componentType,
    settings: comp.settings,
    outputs: comp.outputs,
    variables: comp.variables,
    canList,
    canQuery,
    canBackupsList,
  });
  return React.createElement(
    "div",
    null,
    `${comp.project}/${comp.environment}/${comp.component}`,
  );
}

function OrphanPanel() {
  api.useComponent();
  return null;
}

function HooksPanel({
  onCapture,
}: {
  readonly onCapture: (result: {
    readonly listQuery: UseQueryResult<{ tables: string[] }>;
    readonly runMutation: UseMutationResult<{ sql: string }, { rows: number }>;
    readonly tailStream: UseStreamResult<{ format: string }, { step: number }>;
    readonly invalidateBackupsList: () => void;
    readonly invalidateBackupsNamespace: () => void;
    readonly invalidateAll: () => void;
  }) => void;
}) {
  const utils = api.useUtils();
  const listQuery = api.sql.listTables.useQuery(undefined, { enabled: false });
  const runMutation = api.sql.query.useMutation();
  const tailStream = api.backups.tail.useStream({ format: "sql" });

  onCapture({
    listQuery,
    runMutation,
    tailStream,
    invalidateBackupsList: () => utils.backups.list.invalidate(),
    invalidateBackupsNamespace: () => utils.backups.invalidate(),
    invalidateAll: () => utils.invalidate(),
  });
  return null;
}

describe("@moonrake/plugin/react createClient and PluginPanelHostProvider", () => {
  it("provides typed component context and nested useCan() checks", () => {
    const bridge = createTestBridge();
    let captured:
      | {
          readonly project: string;
          readonly environment: string;
          readonly namespace: string;
          readonly component: string;
          readonly componentType: string;
          readonly settings: Readonly<{
            version: "16" | "17";
            replicas: number;
          }>;
          readonly outputs: Readonly<{ host: string }>;
          readonly variables: Readonly<Record<string, string>>;
          readonly canList: boolean;
          readonly canQuery: boolean;
          readonly canBackupsList: boolean;
        }
      | undefined;

    const html = renderToStaticMarkup(
      React.createElement(
        PluginPanelHostProvider,
        { bridge },
        React.createElement(ComponentAndCanPanel, {
          onCapture: (result) => {
            captured = result;
          },
        }),
      ),
    );

    assert.equal(html, "<div>acme/production/orders-db</div>");
    assert.ok(captured);
    assert.equal(captured.namespace, "acme-production");
    assert.equal(captured.componentType, "postgres");
    assert.deepEqual(captured.settings, { version: "16", replicas: 2 });
    assert.deepEqual(captured.outputs, { host: "orders-db.svc" });
    assert.deepEqual(captured.variables, { PGDATABASE: "orders" });
    assert.equal(captured.canList, true);
    assert.equal(captured.canQuery, true);
    assert.equal(captured.canBackupsList, false);
  });

  it("throws a helpful error when hooks are used outside PluginPanelHostProvider", () => {
    assert.throws(
      () => renderToStaticMarkup(React.createElement(OrphanPanel)),
      /PluginPanelHostProvider/,
    );
  });

  it("invokes query refetch, mutation mutateAsync, stream start/stop, and nested utils.invalidate()", async () => {
    const calls: InvokeActionBridgeArgs[] = [];
    const invalidations: (string | undefined)[] = [];
    let observedSignal: AbortSignal | undefined;
    let resolveGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });

    const bridge = createTestBridge({
      invokeAction: async (args) => {
        calls.push(args);
        if (args.actionId === "sql-list-tables") {
          return { tables: ["users", "orders"] };
        }
        return { rows: 7 };
      },
      async *streamAction(args) {
        observedSignal = args.signal;
        yield { event: "first", data: { step: 1 } };
        await gate;
        if (args.signal?.aborted) return;
        yield { event: "second", data: { step: 2 } };
      },
      onInvalidate: (prefix) => {
        invalidations.push(prefix);
      },
    });

    let captured:
      | {
          readonly listQuery: UseQueryResult<{ tables: string[] }>;
          readonly runMutation: UseMutationResult<
            { sql: string },
            { rows: number }
          >;
          readonly tailStream: UseStreamResult<
            { format: string },
            { step: number }
          >;
          readonly invalidateBackupsList: () => void;
          readonly invalidateBackupsNamespace: () => void;
          readonly invalidateAll: () => void;
        }
      | undefined;

    renderToStaticMarkup(
      React.createElement(
        PluginPanelHostProvider,
        { bridge },
        React.createElement(HooksPanel, {
          onCapture: (result) => {
            captured = result;
          },
        }),
      ),
    );

    assert.ok(captured);
    assert.equal(captured.listQuery.isLoading, false);
    assert.equal(captured.listQuery.isFetching, false);
    assert.equal(captured.runMutation.isPending, false);
    assert.equal(captured.tailStream.isStreaming, false);

    // Query refetch maps nested path -> "sql-list-tables"
    const tables = await captured.listQuery.refetch();
    assert.deepEqual(tables, { tables: ["users", "orders"] });
    assert.equal(calls[0]?.actionId, "sql-list-tables");

    // Mutation mutateAsync maps nested path -> "sql-query"
    const mutRes = await captured.runMutation.mutateAsync({
      sql: "DELETE FROM tmp",
    });
    assert.deepEqual(mutRes, { rows: 7 });
    assert.equal(calls[1]?.actionId, "sql-query");
    assert.deepEqual(calls[1]?.payload, { sql: "DELETE FROM tmp" });

    // Nested invalidation prefixes
    captured.invalidateBackupsList();
    captured.invalidateBackupsNamespace();
    captured.invalidateAll();
    assert.deepEqual(invalidations, ["backups-list", "backups", undefined]);

    // Stream start & abort on stop()
    const running = captured.tailStream.start();
    await Promise.resolve();
    assert.ok(observedSignal instanceof AbortSignal);
    assert.equal(observedSignal.aborted, false);
    captured.tailStream.stop();
    assert.equal(observedSignal.aborted, true);
    resolveGate?.();
    await running;
    captured.tailStream.clear();
  });

  it("re-exports definePanels and createCanProxy for synchronous visibility checks", () => {
    const panels = definePanels<typeof testPlugin>([
      {
        id: "backups",
        title: "Backups",
        target: ["postgres"],
        visible: ({ can }) => can.backups.list() || can.backups.tail(),
        component: async () => ({ default: () => null }),
      },
    ]);

    assert.equal(panels.length, 1);
    assert.deepEqual(panels[0]?.componentTypes, ["postgres"]);

    const can = createCanProxy<typeof testPlugin.actions>(
      new Set(["backups-tail"]),
    );
    assert.equal(can.backups.tail(), true);
    assert.equal(can.backups.list(), false);
    assert.equal(
      panels[0]?.visible?.({
        can,
        settings: { version: "16", replicas: 1 },
        component: {
          name: "db",
          type: "postgres",
          project: "acme",
          environment: "prod",
        },
      }),
      true,
    );
  });

  it("does not invoke onError when useMutation onSuccess throws", async () => {
    const errorCalls: Error[] = [];
    let capturedMutation:
      | UseMutationResult<{ sql: string }, { rows: number }>
      | undefined;

    const bridge = createTestBridge({
      invokeAction: async () => ({ rows: 1 }),
    });

    renderToStaticMarkup(
      React.createElement(
        PluginPanelHostProvider,
        { bridge },
        React.createElement(MutationCallbackProbe, {
          onCapture: (mutation) => {
            capturedMutation = mutation;
          },
          onError: (err) => {
            errorCalls.push(err);
          },
        }),
      ),
    );

    assert.ok(capturedMutation);
    await assert.rejects(
      () =>
        capturedMutation?.mutateAsync({ sql: "SELECT 1" }) ?? Promise.resolve(),
      /onSuccess boom/,
    );
    assert.equal(errorCalls.length, 0);
  });
});

function MutationCallbackProbe(props: {
  onCapture: (
    mutation: UseMutationResult<{ sql: string }, { rows: number }>,
  ) => void;
  onError: (err: Error) => void;
}) {
  const mutation = api.sql.query.useMutation({
    onSuccess: () => {
      throw new Error("onSuccess boom");
    },
    onError: props.onError,
  });
  props.onCapture(mutation);
  return null;
}
