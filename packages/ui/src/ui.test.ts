import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { brand } from "../dist/brand.js";
import {
  ActionButton,
  AreaChart,
  BarChart,
  CodeEditor,
  type CodeEditorDocView,
  CopyButton,
  chartUtils,
  codeEditor,
  copyButton,
  DataTable,
  type DataTableColumn,
  type DataTableProps,
  DisclosureItem,
  DisclosureList,
  dataTable,
  EmptyState,
  ErrorState,
  FileBrowser,
  fileBrowser,
  type JsonSchemaObject,
  JsonViewer,
  LineChart,
  LogViewer,
  logViewer,
  MetricCard,
  Notice,
  PageHeader,
  PageSection,
  PropertyList,
  PropertyRow,
  SchemaForm,
  SearchInput,
  Sparkline,
  SplitPane,
  StatusBadge,
  schemaForm,
  TreeView,
  treeView,
  UploadDropzone,
} from "../dist/index.js";
import { release } from "../dist/release.js";

describe("@moonrake/ui entry points", () => {
  it("exports brand and release metadata", () => {
    assert.equal(brand.name, "Moonrake");
    const parsed = release.parse("v0.2.0-beta.1");
    assert.ok(parsed);
    assert.equal(parsed.stage, "beta");
    assert.equal(release.label(parsed.stage), "Beta");
  });
});

describe("dataTable helpers", () => {
  const rows = [
    { id: "1", name: "postgres-primary", size: 512 },
    { id: "2", name: "redis-cache", size: 64 },
    { id: "3", name: "minio-storage", size: 2048 },
  ];
  const columns = [
    {
      id: "name",
      header: "Name",
      accessor: (r: (typeof rows)[number]) => r.name,
      sortable: true,
    },
    {
      id: "size",
      header: "Size",
      accessor: (r: (typeof rows)[number]) => r.size,
      sortable: true,
    },
  ];

  it("filters, sorts, and paginates rows", () => {
    const filtered = dataTable.filterRows({ rows, columns, query: "redis" });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]?.id, "2");

    const sorted = dataTable.sortRows({
      rows,
      columns,
      sort: { columnId: "size", direction: "desc" },
    });
    assert.deepEqual(
      sorted.map((r) => r.id),
      ["3", "1", "2"],
    );

    const page = dataTable.paginateRows({ rows: sorted, page: 2, pageSize: 2 });
    assert.deepEqual(
      page.map((r) => r.id),
      ["2"],
    );
  });
});

describe("schemaForm helpers", () => {
  const schema: JsonSchemaObject = {
    type: "object",
    required: ["host", "port"],
    properties: {
      host: {
        type: "string",
        minLength: 3,
        "x-moonrake": { group: "Connection", order: 1, varRef: true },
      },
      port: {
        type: "integer",
        minimum: 1,
        maximum: 65535,
        default: 5432,
        "x-moonrake": { group: "Connection", order: 2, varRef: true },
      },
      password: {
        type: "string",
        "x-moonrake": { group: "Auth", secret: true, scope: "environment" },
      },
    },
  };

  it("groups fields, extracts defaults, and validates values with varRef support", () => {
    const groups = schemaForm.groupFields({ schema });
    assert.equal(groups.length, 2);
    assert.equal(groups[0]?.name, "Connection");
    assert.equal(groups[0]?.fields.length, 2);

    const defaults = schemaForm.getDefaultValues({ schema });
    assert.deepEqual(defaults, { port: 5432 });

    const missingErrors = schemaForm.validate({ schema, values: {} });
    assert.ok(missingErrors.host);
    assert.ok(missingErrors.port);

    const varRefErrors = schemaForm.validate({
      schema,
      values: { host: "${{ pg.HOST }}", port: "${{ pg.PORT }}" },
    });
    assert.deepEqual(varRefErrors, {});

    const inheritedErrors = schemaForm.validate({
      schema,
      values: { port: 5433 },
      baseValues: { host: "db.internal", port: 5432 },
    });
    assert.deepEqual(inheritedErrors, {});
  });

  it("supports standard JSON Schema keywords (writeOnly, readOnly, examples) and top-level metadata keys", () => {
    const pureSchema: JsonSchemaObject = {
      type: "object",
      properties: {
        engineVersion: {
          type: "string",
          title: "Engine Version",
          readOnly: true,
          default: "16",
          group: "General",
        },
        apiToken: {
          type: "string",
          title: "API Token",
          writeOnly: true,
          examples: ["sk_live_example"],
          group: "Security",
        },
        storageGi: {
          type: "integer",
          default: 20,
          examples: [50],
          unit: "Gi",
          group: "Resources",
        },
      },
    };

    const groups = schemaForm.groupFields({ schema: pureSchema });
    assert.deepEqual(
      groups.map((g) => g.name),
      ["General", "Security", "Resources"],
    );

    const html = renderToStaticMarkup(
      React.createElement(SchemaForm, {
        schema: pureSchema,
        values: {},
        onChange: () => {},
      }),
    );

    assert.ok(html.includes('type="password"'));
    assert.ok(html.includes('placeholder="sk_live_example"'));
    assert.ok(html.includes('placeholder="50"'));
    assert.ok(html.includes("Secret"));
    assert.ok(html.includes("Immutable"));
    assert.ok(html.includes("disabled"));
    assert.ok(html.includes("Gi"));
  });

  it("scopes field DOM ids per SchemaForm instance so side-by-side forms have no duplicate ids", () => {
    const sharedSchema: JsonSchemaObject = {
      type: "object",
      properties: {
        host: { type: "string", title: "Host" },
        port: { type: "integer", title: "Port" },
        secret: { type: "string", title: "Secret", writeOnly: true },
        mode: { type: "string", title: "Mode", enum: ["fast", "safe"] },
        tls: { type: "boolean", title: "TLS" },
        confirm: { type: "boolean", title: "Confirm", widget: "checkbox" },
        notes: { type: "string", title: "Notes", widget: "textarea" },
      },
    };
    const fieldNames = Object.keys(sharedSchema.properties ?? {});

    const html = renderToStaticMarkup(
      React.createElement(
        "div",
        null,
        React.createElement(SchemaForm, {
          schema: sharedSchema,
          values: { host: "db.local", port: 5432, mode: "safe", tls: true },
          onChange: () => {},
          scope: "component",
          mode: "edit",
        }),
        React.createElement(SchemaForm, {
          schema: sharedSchema,
          values: { host: "db.prod" },
          baseValues: { host: "db.local", port: 5432, mode: "safe", tls: true },
          onChange: () => {},
          scope: "environment",
          mode: "edit",
        }),
      ),
    );

    const forms = html.match(/<form[\s\S]*?<\/form>/g) ?? [];
    assert.equal(forms.length, 2);

    const extractAttr = (markup: string, attr: "id" | "for"): string[] =>
      Array.from(
        markup.matchAll(new RegExp(`\\b${attr}="([^"]+)"`, "g")),
        (match) => match[1] ?? "",
      );

    const allIds = extractAttr(html, "id");
    assert.equal(allIds.length, fieldNames.length * 2);
    assert.equal(
      new Set(allIds).size,
      allIds.length,
      `expected unique DOM ids, got: ${allIds.join(", ")}`,
    );

    const form1Markup = forms[0] ?? "";
    const form2Markup = forms[1] ?? "";
    const form1Ids = extractAttr(form1Markup, "id");
    const form2Ids = extractAttr(form2Markup, "id");
    const form1Fors = extractAttr(form1Markup, "for");
    const form2Fors = extractAttr(form2Markup, "for");

    assert.equal(form1Ids.length, fieldNames.length);
    assert.equal(form2Ids.length, fieldNames.length);

    const form1IdSet = new Set(form1Ids);
    const form2IdSet = new Set(form2Ids);

    for (const id of form1Ids) {
      assert.ok(
        !form2IdSet.has(id),
        `id ${id} must not be shared across forms`,
      );
    }

    for (const fieldName of fieldNames) {
      const suffix = `-schema-field-${fieldName}`;
      const match1 = form1Ids.filter(
        (id) => id.endsWith(suffix) && id.length > suffix.length,
      );
      const match2 = form2Ids.filter(
        (id) => id.endsWith(suffix) && id.length > suffix.length,
      );
      assert.equal(match1.length, 1);
      assert.equal(match2.length, 1);
      assert.notEqual(match1[0], match2[0]);
      assert.ok(form1Fors.includes(match1[0] ?? ""));
      assert.ok(form2Fors.includes(match2[0] ?? ""));
    }

    for (const htmlFor of form1Fors) {
      assert.ok(
        form1IdSet.has(htmlFor),
        `form 1 label for="${htmlFor}" should match a control id in form 1`,
      );
    }
    for (const htmlFor of form2Fors) {
      assert.ok(
        form2IdSet.has(htmlFor),
        `form 2 label for="${htmlFor}" should match a control id in form 2`,
      );
    }
  });
});

describe("treeView, fileBrowser, logViewer, and chartUtils helpers", () => {
  it("flattens expanded tree nodes", () => {
    const nodes = [
      {
        id: "proj-a",
        label: "Project A",
        children: [
          {
            id: "env-prod",
            label: "production",
            children: [{ id: "svc-db", label: "postgres" }],
          },
        ],
      },
    ];
    const allIds = treeView.collectNodeIds({ nodes });
    assert.deepEqual(allIds, ["proj-a", "env-prod"]);

    const collapsed = treeView.flattenVisibleNodes({
      nodes,
      expandedIds: new Set(["proj-a"]),
    });
    assert.deepEqual(
      collapsed.map((e) => e.node.id),
      ["proj-a", "env-prod"],
    );
  });

  it("formats bytes and parses breadcrumbs", () => {
    assert.equal(fileBrowser.formatBytes({ bytes: 512 }), "512 B");
    assert.equal(fileBrowser.formatBytes({ bytes: 1536 }), "1.50 KB");
    assert.deepEqual(
      fileBrowser.parseBreadcrumbs({ prefix: "backups/2026/daily/" }),
      [
        { label: "backups", prefix: "backups/" },
        { label: "2026", prefix: "backups/2026/" },
        { label: "daily", prefix: "backups/2026/daily/" },
      ],
    );
  });

  it("filters and serializes logs", () => {
    const entries = [
      { message: "Server started", level: "info", source: "api" },
      { message: "Connection refused", level: "error", source: "db" },
    ];
    const filtered = logViewer.filter({ lines: entries, query: "error" });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]?.message, "Connection refused");
    assert.equal(
      logViewer.serialize({ lines: filtered, includeTimestamps: false }),
      "db Connection refused",
    );
  });

  it("computes chart domains and paths", () => {
    assert.deepEqual(
      chartUtils.computeDomain({ values: [10, 40], includeZero: true }),
      { min: 0, max: 40 },
    );
    assert.equal(chartUtils.formatCompactNumber({ value: 2500 }), "2.5k");
    assert.equal(
      chartUtils.buildLinePath({
        points: [
          { x: 0, y: 10 },
          { x: 10, y: 20 },
        ],
      }),
      "M0.00,10.00 L10.00,20.00",
    );
  });
});

describe("SSR rendering of plugin panel kit components", () => {
  it("renders all panel kit components to valid HTML markup", () => {
    const sampleData = [
      { label: "00:00", value: 12 },
      { label: "01:00", value: 28 },
    ];

    const html = renderToStaticMarkup(
      React.createElement(
        "div",
        null,
        React.createElement(
          StatusBadge,
          { tone: "success", dot: true },
          "Healthy",
        ),
        React.createElement(ActionButton, { onAction: () => {} }, "Run"),
        React.createElement(CopyButton, {
          value: "postgres://localhost:5432/app",
          label: "Copy URL",
        }),
        React.createElement(EmptyState, { title: "No records" }),
        React.createElement(ErrorState, { message: "Failed to fetch" }),
        React.createElement<DataTableProps<{ id: string; name: string }>>(
          DataTable,
          {
            data: [{ id: "1", name: "alpha" }],
            columns: [
              {
                id: "name",
                header: "Name",
                accessor: (r) => r.name,
              },
            ] satisfies DataTableColumn<{ id: string; name: string }>[],
            searchable: true,
          },
        ),
        React.createElement(SchemaForm, {
          schema: { type: "object", properties: { name: { type: "string" } } },
          values: { name: "demo" },
          onChange: () => {},
        }),
        React.createElement(CodeEditor, {
          value: "SELECT 1;",
          language: "sql",
        }),
        React.createElement(JsonViewer, { value: { ok: true, count: 3 } }),
        React.createElement(LogViewer, {
          lines: [{ message: "GET /health 200 1ms" }],
          filterable: true,
        }),
        React.createElement(LineChart, { data: sampleData }),
        React.createElement(AreaChart, { data: sampleData }),
        React.createElement(BarChart, { data: sampleData }),
        React.createElement(Sparkline, { data: [1, 4, 2, 5] }),
        React.createElement(MetricCard, {
          label: "Throughput",
          value: "1.2k/s",
          delta: "+4%",
          trend: "up",
          sparkline: [1, 2, 3],
        }),
        React.createElement(FileBrowser, {
          prefix: "data/",
          entries: [
            {
              key: "data/dump.sql",
              name: "dump.sql",
              isDirectory: false,
              size: 1024,
            },
          ],
          onNavigate: () => {},
        }),
        React.createElement(UploadDropzone, { onFiles: () => {} }),
        React.createElement(TreeView, {
          nodes: [
            {
              id: "p1",
              label: "my-project",
              children: [{ id: "e1", label: "prod" }],
            },
          ],
          defaultExpandAll: true,
        }),
        React.createElement(SplitPane, {
          first: React.createElement("div", null, "Editor"),
          second: React.createElement("div", null, "Results"),
        }),
        React.createElement(PageHeader, {
          title: "Moonrake",
          leading: React.createElement("span", null, "M"),
          description: "Official components",
        }),
        React.createElement(
          PageSection,
          { eyebrow: "Status", title: "Availability" },
          React.createElement(
            PropertyList,
            { framed: true },
            React.createElement(
              PropertyRow,
              { label: "Reference", mono: true, copyValue: "ghcr.io/x:v1" },
              "ghcr.io/x:v1",
            ),
          ),
        ),
        React.createElement(
          Notice,
          { tone: "warning", title: "Approval required" },
          "New permissions pending.",
        ),
        React.createElement(
          DisclosureList,
          null,
          React.createElement(
            DisclosureItem,
            {
              title: "Database",
              expanded: true,
              onToggle: () => {},
            },
            "Providers",
          ),
        ),
        React.createElement(SearchInput, {
          value: "db",
          onValueChange: () => {},
        }),
      ),
    );

    assert.ok(html.includes("Healthy"));
    assert.ok(html.includes("Copy URL"));
    assert.ok(html.includes("No records"));
    assert.ok(html.includes("Failed to fetch"));
    assert.ok(html.includes("dump.sql"));
    assert.ok(html.includes("my-project"));
    assert.ok(html.includes("Throughput"));
    assert.ok(html.includes("Approval required"));
    assert.ok(html.includes("ghcr.io/x:v1"));
    assert.ok(html.includes("Availability"));
    assert.ok(html.includes("Providers"));
  });
});

describe("copyButton controller", () => {
  const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  it("no-ops safely when clipboard is unavailable or lacks writeText", async () => {
    const states: boolean[] = [];
    const missingClipboard = copyButton.createController({
      onCopiedChange: (next) => states.push(next),
      getClipboard: () => undefined,
    });
    assert.doesNotThrow(() => missingClipboard.copy("secret"));

    const invalidClipboard = copyButton.createController({
      onCopiedChange: (next) => states.push(next),
      getClipboard: () => ({}),
    });
    assert.doesNotThrow(() => invalidClipboard.copy("secret"));

    await flushMicrotasks();
    assert.deepEqual(states, []);
    missingClipboard.dispose();
    invalidClipboard.dispose();
  });

  it("swallows rejected and synchronously thrown clipboard errors without unhandled rejections", async () => {
    const states: boolean[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const rejecting = copyButton.createController({
        onCopiedChange: (next) => states.push(next),
        getClipboard: () => ({
          writeText: () => Promise.reject(new Error("permission denied")),
        }),
      });
      rejecting.copy("secret");

      const throwing = copyButton.createController({
        onCopiedChange: (next) => states.push(next),
        getClipboard: () => ({
          writeText: () => {
            throw new Error("sync security error");
          },
        }),
      });
      assert.doesNotThrow(() => throwing.copy("secret"));

      await flushMicrotasks();
      assert.deepEqual(states, []);
      assert.deepEqual(unhandled, []);
      rejecting.dispose();
      throwing.dispose();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("sets copied state, preserves clipboard receiver, and resets timer on rapid clicks", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const states: boolean[] = [];
    const written: string[] = [];
    const clipboardObj = {
      tag: "receiver-ok",
      writeText(this: { tag: string }, value: string) {
        assert.equal(this.tag, "receiver-ok");
        written.push(value);
        return Promise.resolve();
      },
    };

    const controller = copyButton.createController({
      onCopiedChange: (next) => states.push(next),
      resetDelayMs: 1400,
      getClipboard: () => clipboardObj,
    });

    controller.copy("first");
    await flushMicrotasks();
    assert.deepEqual(written, ["first"]);
    assert.deepEqual(states, [true]);

    t.mock.timers.tick(900);
    assert.deepEqual(states, [true]);

    controller.copy("second");
    await flushMicrotasks();
    assert.deepEqual(written, ["first", "second"]);
    assert.deepEqual(states, [true, true]);

    // Original timer (at 1400ms total) must have been cleared by the second copy.
    t.mock.timers.tick(600);
    assert.deepEqual(states, [true, true]);

    // Second timer completes 1400ms after the second copy (800ms remaining).
    t.mock.timers.tick(800);
    assert.deepEqual(states, [true, true, false]);
    controller.dispose();
  });

  it("clears active reset timer on dispose", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const states: boolean[] = [];
    const controller = copyButton.createController({
      onCopiedChange: (next) => states.push(next),
      resetDelayMs: 1400,
      getClipboard: () => ({
        writeText: () => Promise.resolve(),
      }),
    });

    controller.copy("value");
    await flushMicrotasks();
    assert.deepEqual(states, [true]);

    controller.dispose();
    t.mock.timers.tick(2000);
    assert.deepEqual(states, [true]);
  });

  it("ignores late writeText resolution after dispose and does not schedule a timer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const states: boolean[] = [];
    let resolveWrite: (() => void) | undefined;
    const controller = copyButton.createController({
      onCopiedChange: (next) => states.push(next),
      resetDelayMs: 1400,
      getClipboard: () => ({
        writeText: () =>
          new Promise<void>((resolve) => {
            resolveWrite = resolve;
          }),
      }),
    });

    controller.copy("value");
    controller.dispose();

    resolveWrite?.();
    await flushMicrotasks();
    t.mock.timers.tick(2000);
    assert.deepEqual(states, []);
  });
});

describe("codeEditor controlled value sync", () => {
  function createMockView(
    initialDoc: string,
    onUpdate: (docChanged: boolean, doc: string) => void,
  ): {
    view: CodeEditorDocView;
    getDoc(): string;
    getDispatchCount(): number;
    simulateUserEdit(nextDoc: string): void;
    simulateNonDocUpdate(): void;
  } {
    let doc = initialDoc;
    let dispatchCount = 0;

    const view: CodeEditorDocView = {
      state: {
        doc: {
          toString: () => doc,
        },
      },
      dispatch({ changes }) {
        dispatchCount += 1;
        doc = `${doc.slice(0, changes.from)}${changes.insert}${doc.slice(changes.to)}`;
        onUpdate(true, doc);
      },
    };

    return {
      view,
      getDoc: () => doc,
      getDispatchCount: () => dispatchCount,
      simulateUserEdit(nextDoc: string) {
        doc = nextDoc;
        onUpdate(true, doc);
      },
      simulateNonDocUpdate() {
        onUpdate(false, doc);
      },
    };
  }

  it("suppresses onChange during controlled value prop sync while firing on user edits", () => {
    const syncingRef = { current: false };
    const changes: string[] = [];
    const editor = createMockView("SELECT 1;", (docChanged, doc) => {
      codeEditor.handleDocUpdate({
        update: {
          docChanged,
          state: { doc: { toString: () => doc } },
        },
        syncingRef,
        onChange: (next) => changes.push(next),
      });
    });

    const synced = codeEditor.syncControlledValue({
      view: editor.view,
      value: "SELECT 2;",
      syncingRef,
    });
    assert.equal(synced, true);
    assert.equal(editor.getDoc(), "SELECT 2;");
    assert.equal(editor.getDispatchCount(), 1);
    assert.equal(syncingRef.current, false);
    assert.deepEqual(changes, []);

    // Normal user edit still emits onChange.
    editor.simulateUserEdit("SELECT 2; -- edited");
    assert.deepEqual(changes, ["SELECT 2; -- edited"]);

    // Non-doc updates (e.g. selection or compartment reconfiguration) never emit onChange.
    editor.simulateNonDocUpdate();
    assert.deepEqual(changes, ["SELECT 2; -- edited"]);
  });

  it("does not dispatch when controlled value already matches document", () => {
    const syncingRef = { current: false };
    const changes: string[] = [];
    const editor = createMockView('{"ok":true}', (docChanged, doc) => {
      codeEditor.handleDocUpdate({
        update: {
          docChanged,
          state: { doc: { toString: () => doc } },
        },
        syncingRef,
        onChange: (next) => changes.push(next),
      });
    });

    const synced = codeEditor.syncControlledValue({
      view: editor.view,
      value: '{"ok":true}',
      syncingRef,
    });
    assert.equal(synced, false);
    assert.equal(editor.getDispatchCount(), 0);
    assert.equal(syncingRef.current, false);
    assert.deepEqual(changes, []);
  });

  it("resets syncingRef in finally when view.dispatch throws so subsequent user edits still fire onChange", () => {
    const syncingRef = { current: false };
    const changes: string[] = [];
    const throwingView: CodeEditorDocView = {
      state: {
        doc: {
          toString: () => "old",
        },
      },
      dispatch() {
        assert.equal(syncingRef.current, true);
        throw new Error("dispatch failed");
      },
    };

    assert.throws(
      () =>
        codeEditor.syncControlledValue({
          view: throwingView,
          value: "new",
          syncingRef,
        }),
      /dispatch failed/,
    );
    assert.equal(syncingRef.current, false);

    // Subsequent user-driven update must not be stuck suppressed.
    codeEditor.handleDocUpdate({
      update: {
        docChanged: true,
        state: { doc: { toString: () => "user typed" } },
      },
      syncingRef,
      onChange: (next) => changes.push(next),
    });
    assert.deepEqual(changes, ["user typed"]);

    // Missing onChange callback is a safe no-op.
    assert.doesNotThrow(() =>
      codeEditor.handleDocUpdate({
        update: {
          docChanged: true,
          state: { doc: { toString: () => "ignored" } },
        },
        syncingRef,
      }),
    );
  });
});
