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
  chartUtils,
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
