import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  ActionValidationError,
  defineAction,
  defineComponentType,
  defineOutput,
  definePanel,
  definePlugin,
  defineSettings,
  JSON_SCHEMA_2020_12,
  PLUGIN_API_VERSION,
  serializeManifest,
} from "../dist/index.js";

describe("defineSettings", () => {
  it("compiles a Zod object schema to JSON Schema 2020-12 with x-moonrake hints", () => {
    const settings = defineSettings(
      z.object({
        version: z
          .enum(["15", "16", "17"])
          .default("16")
          .describe("PostgreSQL major version"),
        storageGi: z.number().int().min(1).max(1000).default(10),
        password: z.string().min(8),
        connectionUrl: z.string().optional(),
        config: z.string().optional(),
      }),
      {
        version: {
          widget: "select",
          scope: "project",
          group: "General",
          order: 1,
          immutable: true,
        },
        storageGi: {
          widget: "number",
          scope: "both",
          group: "Resources",
          order: 2,
          unit: "Gi",
        },
        password: {
          widget: "password",
          scope: "environment",
          secret: true,
          varRef: true,
          group: "Auth",
          order: 3,
          placeholder: "Enter password",
        },
        config: {
          widget: "code",
          language: "sql",
          group: "Advanced",
          order: 4,
        },
      },
    );

    const schema = settings.jsonSchema;
    assert.equal(schema.$schema, JSON_SCHEMA_2020_12);
    assert.equal(schema.type, "object");
    assert.deepEqual(schema.properties.version?.enum, ["15", "16", "17"]);
    assert.equal(schema.properties.version?.default, "16");
    assert.equal(
      schema.properties.version?.description,
      "PostgreSQL major version",
    );
    assert.deepEqual(schema.properties.version?.["x-moonrake"], {
      widget: "select",
      scope: "project",
      group: "General",
      order: 1,
      immutable: true,
    });
    assert.equal(schema.properties.storageGi?.type, "integer");
    assert.equal(schema.properties.storageGi?.minimum, 1);
    assert.equal(schema.properties.storageGi?.maximum, 1000);
    assert.equal(schema.properties.storageGi?.["x-moonrake"]?.unit, "Gi");
    assert.equal(schema.properties.password?.["x-moonrake"]?.secret, true);
    assert.equal(schema.properties.password?.["x-moonrake"]?.varRef, true);
    assert.equal(
      schema.properties.password?.["x-moonrake"]?.scope,
      "environment",
    );
    assert.equal(schema.properties.config?.["x-moonrake"]?.language, "sql");
    assert.ok(schema.required?.includes("password"));
    assert.ok(!schema.required?.includes("connectionUrl"));
  });

  it("throws when uiMeta references an unknown field", () => {
    const schema = z.object({ host: z.string() });
    const badMeta: Record<string, { group: string }> = {
      nonExistent: { group: "Broken" },
    };
    assert.throws(() => defineSettings(schema, badMeta), /nonExistent/);
  });
});

describe("definePlugin and serializeManifest", () => {
  it("supports a plugin with 0 component types attaching to * and <plugin>/<componentType>", () => {
    const inspectAction = defineAction({
      id: "inspect-logs",
      displayName: "Inspect Logs",
      description: "Inspect recent diagnostics",
      componentTypes: ["*", "postgres/database"],
      role: "viewer",
      mutating: false,
      input: z.object({ limit: z.number().int().min(1).default(50) }),
      output: z.object({ lines: z.array(z.string()) }),
      handler: async (_ctx, input) => ({
        lines: [`fetched ${input.limit}`],
      }),
    });

    const panel = definePanel({
      id: "diagnostics",
      title: "Diagnostics",
      icon: "activity",
      componentTypes: ["*", "postgres/database"],
      entrypoint: "panels/diagnostics.js",
      requiredAction: "inspect-logs",
    });

    const plugin = definePlugin({
      name: "diagnostics-kit",
      displayName: "Diagnostics Kit",
      description: "Cross-component diagnostics",
      version: "1.0.0",
      componentTypes: [],
      actions: [inspectAction],
      panels: [panel],
      backend: { chart: "charts/backend", port: 8080 },
    });

    const manifest = serializeManifest(plugin, "0.1.0");
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.name, "diagnostics-kit");
    assert.equal(manifest.pluginApiVersion, "0.1.0");
    assert.equal(manifest.componentTypes.length, 0);
    assert.equal(manifest.actions.length, 1);
    assert.deepEqual(manifest.actions[0]?.componentTypes, [
      "*",
      "postgres/database",
    ]);
    assert.equal(manifest.actions[0]?.streaming, false);
    assert.equal(manifest.actions[0]?.inputSchema.$schema, JSON_SCHEMA_2020_12);
    assert.equal(
      manifest.actions[0]?.outputSchema?.$schema,
      JSON_SCHEMA_2020_12,
    );
    assert.equal(manifest.panels.length, 1);
    assert.equal(manifest.panels[0]?.requiredAction, "inspect-logs");
    assert.deepEqual(manifest.backend, { chart: "charts/backend", port: 8080 });
  });

  it("supports a plugin with 1 component type, outputs, permissions, and streaming actions", () => {
    const pgSettings = defineSettings(
      z.object({
        version: z.enum(["16", "17"]).default("16"),
        replicas: z.number().int().min(1).default(1),
      }),
      {
        version: { scope: "project", group: "Engine", order: 1 },
        replicas: { scope: "environment", group: "Scaling", order: 2 },
      },
    );

    const dbType = defineComponentType({
      id: "database",
      displayName: "PostgreSQL Database",
      description: "Managed PostgreSQL instance",
      icon: "database",
      settings: pgSettings,
      chart: "charts/postgres",
      outputs: [
        defineOutput({
          name: "host",
          description: "Cluster-internal hostname",
          source: { kind: "service", key: "host" },
        }),
        defineOutput({
          name: "password",
          description: "Superuser password",
          sensitive: true,
          source: { kind: "secret", name: "pg-auth", key: "password" },
        }),
      ],
    });

    const queryAction = defineAction({
      id: "query",
      displayName: "Run SQL Query",
      componentTypes: ["database"],
      role: "editor",
      mutating: true,
      input: z.object({ sql: z.string().min(1) }),
      output: z.object({ rowCount: z.number().int() }),
      handler: async () => ({ rowCount: 1 }),
    });

    const backupAction = defineAction({
      id: "backup",
      displayName: "Stream Backup",
      componentTypes: ["database"],
      role: "admin",
      mutating: false,
      streaming: true,
      input: z.object({ format: z.enum(["sql", "custom"]).default("sql") }),
      async *handler(_ctx, input) {
        yield { event: "started", data: { format: input.format } };
        yield {
          event: "chunk",
          binaryChunk: new TextEncoder().encode("SELECT 1;\n"),
        };
      },
    });

    const plugin = definePlugin({
      name: "postgres",
      displayName: "PostgreSQL",
      version: "1.2.3",
      homepage: "https://moonrake.io/plugins/postgres",
      repository: "https://github.com/moonrakeproject/plugin-postgres",
      componentTypes: [dbType],
      actions: [queryAction, backupAction],
      panels: [
        definePanel({
          id: "sql-studio",
          title: "SQL Studio",
          componentTypes: ["database"],
          entrypoint: "panels/sql-studio.js",
          requiredAction: "query",
        }),
      ],
      permissions: [
        {
          apiGroups: [""],
          resources: ["secrets"],
          verbs: ["get"],
          resourceNames: ["pg-auth"],
        },
      ],
    });

    const manifest = serializeManifest(plugin);
    assert.equal(manifest.pluginApiVersion, PLUGIN_API_VERSION);
    assert.equal(manifest.componentTypes.length, 1);
    assert.equal(manifest.componentTypes[0]?.schemaVersion, 1);
    assert.equal(manifest.componentTypes[0]?.outputs.length, 2);
    assert.equal(manifest.componentTypes[0]?.outputs[0]?.sensitive, false);
    assert.equal(manifest.componentTypes[0]?.outputs[1]?.sensitive, true);
    assert.equal(manifest.actions[1]?.streaming, true);
    assert.equal(manifest.declaredPermissions?.length, 1);
  });

  it("supports a plugin with multiple component types", () => {
    const primary = defineComponentType({
      id: "primary",
      displayName: "Primary DB",
      chart: "charts/primary",
    });
    const pooler = defineComponentType({
      id: "pooler",
      displayName: "Connection Pooler",
      schemaVersion: 2,
      chart: "charts/pooler",
    });

    const plugin = definePlugin({
      name: "pg-suite",
      displayName: "PostgreSQL Suite",
      version: "2.0.0-alpha.1",
      componentTypes: [primary, pooler],
      panels: [
        definePanel({
          id: "metrics",
          title: "Metrics",
          componentTypes: ["primary", "pooler"],
          entrypoint: "panels/metrics.js",
        }),
      ],
    });

    const manifest = serializeManifest(plugin, "0.1.0");
    assert.deepEqual(
      manifest.componentTypes.map((ct) => ct.id),
      ["primary", "pooler"],
    );
    assert.equal(manifest.componentTypes[1]?.schemaVersion, 2);
    assert.deepEqual(manifest.panels[0]?.componentTypes, ["primary", "pooler"]);
  });

  it("validates manifest constraints and rejects invalid definitions", () => {
    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "Bad_Name",
            displayName: "Bad",
            version: "1.0.0",
          }),
        ),
      /DNS-1035/,
    );

    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "a".repeat(48),
            displayName: "Too Long",
            version: "1.0.0",
          }),
        ),
      /max 47/,
    );

    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "dup-ct",
            displayName: "Dup",
            version: "1.0.0",
            componentTypes: [
              defineComponentType({
                id: "db",
                displayName: "A",
                chart: "c/a",
              }),
              defineComponentType({
                id: "db",
                displayName: "B",
                chart: "c/b",
              }),
            ],
          }),
        ),
      /Duplicate componentType id "db"/,
    );

    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "unknown-target",
            displayName: "Unknown",
            version: "1.0.0",
            panels: [
              definePanel({
                id: "overview",
                title: "Overview",
                componentTypes: ["missing"],
                entrypoint: "panels/overview.js",
              }),
            ],
          }),
        ),
      /Unknown local componentType "missing"/,
    );

    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "bad-entrypoint",
            displayName: "Bad Entry",
            version: "1.0.0",
            panels: [
              definePanel({
                id: "overview",
                title: "Overview",
                componentTypes: ["*"],
                entrypoint: "../escape.js",
              }),
            ],
          }),
        ),
      /parent directories/,
    );

    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "bad-perm",
            displayName: "Bad Perm",
            version: "1.0.0",
            permissions: [
              {
                apiGroups: ["rbac.authorization.k8s.io"],
                resources: ["roles"],
                verbs: ["get"],
              },
            ],
          }),
        ),
      /rbac\.authorization\.k8s\.io/,
    );

    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "wildcard-perm",
            displayName: "Wildcard Perm",
            version: "1.0.0",
            permissions: [
              {
                apiGroups: [""],
                resources: ["*"],
                verbs: ["get"],
              },
            ],
          }),
        ),
      /wildcard/,
    );
  });

  it("validates unary action input and output via execute()", async () => {
    const action = defineAction({
      id: "echo",
      displayName: "Echo",
      componentTypes: ["*"],
      role: "viewer",
      mutating: false,
      input: z.object({ text: z.string().min(2) }),
      output: z.object({ echoed: z.string() }),
      handler: async (_ctx, input) => ({ echoed: input.text }),
    });

    const ctx = {
      project: "demo",
      environment: "dev",
      namespace: "demo-dev",
      component: "api",
      componentType: "app",
      actor: { user: "alice", groups: ["devs"] },
      settings: {},
      variables: {},
      outputs: {},
      signal: new AbortController().signal,
    };

    const ok = await action.execute(ctx, { text: "hello" });
    assert.deepEqual(ok, { echoed: "hello" });

    await assert.rejects(
      () => action.execute(ctx, { text: "x" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );
  });
});
