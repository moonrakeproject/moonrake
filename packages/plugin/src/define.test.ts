import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  ActionValidationError,
  compileSettingsSchema,
  createCanProxy,
  defineComponent,
  definePanels,
  definePlugin,
  defineTarget,
  JSON_SCHEMA_2020_12,
  type JsonSchemaObject,
  PLUGIN_API_VERSION,
  PluginError,
  type StandardSchemaWithJson,
  serializeManifest,
  toActionId,
  toManifestPanels,
  validateWithStandardSchema,
} from "../dist/index.js";
import { createTestCaller } from "../dist/test.js";

describe("settings compilation and Standard Schema support", () => {
  it("compiles a Zod 4 schema via Standard JSON Schema with .meta(), declaration order, and standard keywords", () => {
    const schema = z.object({
      version: z
        .enum(["15", "16", "17"])
        .default("16")
        .describe("PostgreSQL major version")
        .meta({
          title: "Version",
          readOnly: true,
          group: "General",
          scope: "project",
          immutable: true,
        }),
      storageGi: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(10)
        .meta({
          group: "Resources",
          unit: "Gi",
          examples: [20],
          scope: "both",
        }),
      password: z.string().min(8).meta({
        writeOnly: true,
        format: "password",
        group: "Auth",
        secret: true,
        varRef: true,
        scope: "environment",
        placeholder: "Enter password",
      }),
      config: z.string().optional().meta({
        widget: "code",
        language: "sql",
        group: "Advanced",
        order: 99,
      }),
    });

    const compiled = compileSettingsSchema(schema);
    assert.equal(compiled.$schema, JSON_SCHEMA_2020_12);
    assert.equal(compiled.type, "object");

    // Standard JSON Schema keywords preserved
    assert.equal(compiled.properties.version?.title, "Version");
    assert.equal(
      compiled.properties.version?.description,
      "PostgreSQL major version",
    );
    assert.equal(compiled.properties.version?.default, "16");
    assert.equal(compiled.properties.version?.readOnly, true);
    assert.deepEqual(compiled.properties.version?.enum, ["15", "16", "17"]);
    assert.deepEqual(compiled.properties.storageGi?.examples, [20]);
    assert.equal(compiled.properties.password?.writeOnly, true);
    assert.equal(compiled.properties.password?.format, "password");

    // Top-level Moonrake hint keys normalized into x-moonrake with declaration order
    assert.equal(compiled.properties.version?.["group"], undefined);
    assert.deepEqual(compiled.properties.version?.["x-moonrake"], {
      group: "General",
      scope: "project",
      immutable: true,
      order: 0,
    });
    assert.deepEqual(compiled.properties.storageGi?.["x-moonrake"], {
      group: "Resources",
      unit: "Gi",
      scope: "both",
      order: 1,
    });
    assert.deepEqual(compiled.properties.password?.["x-moonrake"], {
      group: "Auth",
      secret: true,
      varRef: true,
      scope: "environment",
      placeholder: "Enter password",
      order: 2,
    });
    // Explicit order respected
    assert.deepEqual(compiled.properties.config?.["x-moonrake"], {
      widget: "code",
      language: "sql",
      group: "Advanced",
      order: 99,
    });
  });

  it("supports custom non-Zod StandardSchemaV1 & StandardJSONSchemaV1 libraries", async () => {
    const customSchema: StandardSchemaWithJson<
      { readonly host: string },
      { readonly host: string }
    > = {
      "~standard": {
        version: 1,
        vendor: "custom-lib",
        validate(value) {
          if (
            typeof value === "object" &&
            value !== null &&
            "host" in value &&
            typeof value.host === "string" &&
            value.host.length > 0
          ) {
            return { value: { host: value.host } };
          }
          return {
            issues: [{ message: "host is required", path: ["host"] }],
          };
        },
        jsonSchema: {
          input: () => ({
            type: "object",
            properties: {
              host: { type: "string", group: "Connection" },
            },
            required: ["host"],
          }),
          output: () => ({
            type: "object",
            properties: {
              host: { type: "string", group: "Connection" },
            },
            required: ["host"],
          }),
        },
      },
    };

    const compiled = compileSettingsSchema(customSchema);
    assert.equal(compiled.$schema, JSON_SCHEMA_2020_12);
    assert.deepEqual(compiled.properties.host?.["x-moonrake"], {
      group: "Connection",
      order: 0,
    });

    const ok = await validateWithStandardSchema(customSchema, {
      host: "db.internal",
    });
    assert.equal(ok.issues, undefined);
    if (ok.issues === undefined) {
      assert.equal(ok.value.host, "db.internal");
    }

    const fail = await validateWithStandardSchema(customSchema, {});
    assert.ok(fail.issues && fail.issues.length === 1);
  });

  it("supports plain JsonSchemaObject as a fallback", () => {
    const raw: JsonSchemaObject = {
      type: "object",
      properties: {
        replicas: {
          type: "integer",
          default: 1,
          group: "Scaling",
        },
        region: {
          type: "string",
          examples: ["us-east-1"],
        },
      },
    };
    const compiled = compileSettingsSchema(raw);
    assert.equal(compiled.$schema, JSON_SCHEMA_2020_12);
    assert.equal(
      compiled.properties.replicas?.["x-moonrake"]?.group,
      "Scaling",
    );
    assert.equal(compiled.properties.replicas?.["x-moonrake"]?.order, 0);
    assert.equal(compiled.properties.region?.["x-moonrake"]?.order, 1);
    assert.deepEqual(compiled.properties.region?.examples, ["us-east-1"]);
  });
});

describe("toActionId", () => {
  it("converts nested camelCase paths to DNS-1035 kebab-case IDs", () => {
    assert.equal(toActionId(["sql", "listTables"]), "sql-list-tables");
    assert.equal(toActionId(["backups", "run"]), "backups-run");
    assert.equal(toActionId(["getHTTPStatus"]), "get-http-status");
    assert.equal(toActionId(["query"]), "query");
  });
});

describe("defineComponent, defineTarget, definePlugin, and serializeManifest", () => {
  it("infers typed settings, outputs, middleware context, and runs cleanup on unary and stream actions", async () => {
    const lifecycle: string[] = [];

    const postgres = defineComponent({
      displayName: "PostgreSQL Database",
      description: "Managed PostgreSQL instance",
      icon: "database",
      chart: "charts/postgres",
      settings: z.object({
        version: z.enum(["16", "17"]).default("16"),
        poolSize: z.number().int().min(1).default(10),
      }),
      outputs: {
        host: "service:host",
        password: {
          source: { kind: "secret", name: "pg-auth", key: "password" },
          description: "Superuser password",
          sensitive: true,
        },
      },
      async use({ ctx, next }) {
        const connectionLabel = `${ctx.outputs.host}:${ctx.settings.poolSize}`;
        lifecycle.push(`open:${connectionLabel}`);
        const db = {
          label: connectionLabel,
          query: (sql: string) => `${sql}@${connectionLabel}`,
          end: async () => {
            lifecycle.push(`close:${connectionLabel}`);
          },
        };
        try {
          return await next({ db });
        } finally {
          await db.end();
        }
      },
    });

    const withAudit = postgres.use(async ({ ctx, next }) => {
      lifecycle.push(`audit:${ctx.actor.user}`);
      return await next({ auditTag: `actor:${ctx.actor.user}` });
    });

    const plugin = definePlugin({
      name: "postgres",
      version: "1.2.3",
      description: "PostgreSQL plugin",
      components: { postgres },
      actions: {
        sql: {
          listTables: postgres.query
            .description("List user tables")
            .output(
              z.object({ tables: z.array(z.string()), label: z.string() }),
            )
            .handler(({ ctx }) => ({
              tables: ["users", "orders"],
              label: ctx.db.label,
            })),
          query: withAudit.mutation
            .role("editor")
            .displayName("Execute SQL")
            .input(z.object({ sql: z.string().min(1) }))
            .output(z.object({ result: z.string(), audit: z.string() }))
            .handler(({ ctx, input }) => ({
              result: ctx.db.query(input.sql),
              audit: ctx.auditTag,
            })),
        },
        backups: {
          stream: postgres.stream
            .role("deployer")
            .input(
              z.object({ format: z.enum(["sql", "custom"]).default("sql") }),
            )
            .handler(async function* ({ ctx, input }) {
              yield {
                event: "started",
                data: { label: ctx.db.label, format: input.format },
              };
              yield {
                event: "chunk",
                binaryChunk: new TextEncoder().encode("SELECT 1;\n"),
              };
              yield { event: "done", data: { ok: true } };
            }),
        },
      },
      permissions: [
        {
          apiGroups: [""],
          resources: ["secrets"],
          verbs: ["get"],
          resourceNames: ["pg-auth"],
        },
      ],
      backend: {
        image: "ghcr.io/moonrakeproject/plugin-postgres:1.2.3",
        port: 8080,
        healthPath: "/health",
      },
    });

    const caller = createTestCaller(plugin, {
      actor: { user: "alice", groups: ["admins"] },
      settings: { poolSize: 24 },
      outputs: { host: "pg.internal", password: "secret" },
    });

    // Unary query with no input schema
    const tables = await caller.sql.listTables();
    assert.deepEqual(tables, {
      tables: ["users", "orders"],
      label: "pg.internal:24",
    });
    assert.deepEqual(lifecycle, [
      "open:pg.internal:24",
      "close:pg.internal:24",
    ]);

    // Chained middleware mutation
    lifecycle.length = 0;
    const queryRes = await caller.sql.query({ sql: "SELECT 1" });
    assert.deepEqual(queryRes, {
      result: "SELECT 1@pg.internal:24",
      audit: "actor:alice",
    });
    assert.deepEqual(lifecycle, [
      "open:pg.internal:24",
      "audit:alice",
      "close:pg.internal:24",
    ]);

    // Streaming action cleans up middleware AFTER stream completes
    lifecycle.length = 0;
    const events: string[] = [];
    for await (const ev of caller.backups.stream({})) {
      events.push(ev.event);
      assert.ok(!lifecycle.includes("close:pg.internal:24"));
    }
    assert.deepEqual(events, ["started", "chunk", "done"]);
    assert.deepEqual(lifecycle, [
      "open:pg.internal:24",
      "close:pg.internal:24",
    ]);

    // Early break on stream still runs middleware finally cleanup
    lifecycle.length = 0;
    for await (const ev of caller.backups.stream({ format: "custom" })) {
      assert.equal(ev.event, "started");
      break;
    }
    assert.deepEqual(lifecycle, [
      "open:pg.internal:24",
      "close:pg.internal:24",
    ]);

    // Input validation error
    await assert.rejects(
      () => caller.sql.query({ sql: "" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    // Panels and manifest serialization
    const panels = definePanels<typeof plugin>([
      {
        id: "sql-studio",
        title: "SQL Studio",
        icon: "terminal",
        target: "postgres",
        visible: ({ can, settings }) =>
          can.sql.listTables() && settings.poolSize > 0,
        component: async () => ({ default: () => null }),
      },
    ]);

    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
      uiEntry: "ui/index.js",
      schemaVersions: { postgres: 3 },
    });

    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.name, "postgres");
    assert.equal(manifest.displayName, "Postgres");
    assert.equal(manifest.pluginApiVersion, PLUGIN_API_VERSION);
    assert.equal(manifest.uiEntry, "ui/index.js");
    assert.equal(manifest.componentTypes.length, 1);
    assert.equal(manifest.componentTypes[0]?.id, "postgres");
    assert.equal(manifest.componentTypes[0]?.schemaVersion, 3);
    assert.deepEqual(
      manifest.componentTypes[0]?.outputs.map((o) => [o.name, o.sensitive]),
      [
        ["host", false],
        ["password", true],
      ],
    );
    assert.deepEqual(
      manifest.actions.map((a) => ({
        id: a.id,
        role: a.role,
        mutating: a.mutating,
        streaming: a.streaming,
        displayName: a.displayName,
      })),
      [
        {
          id: "sql-list-tables",
          role: "viewer",
          mutating: false,
          streaming: false,
          displayName: "Sql List Tables",
        },
        {
          id: "sql-query",
          role: "editor",
          mutating: true,
          streaming: false,
          displayName: "Execute SQL",
        },
        {
          id: "backups-stream",
          role: "deployer",
          mutating: false,
          streaming: true,
          displayName: "Backups Stream",
        },
      ],
    );
    assert.equal(manifest.actions[0]?.inputSchema, undefined);
    assert.equal(
      manifest.actions[0]?.outputSchema?.$schema,
      JSON_SCHEMA_2020_12,
    );
    assert.equal(
      manifest.actions[1]?.inputSchema?.$schema,
      JSON_SCHEMA_2020_12,
    );
    assert.deepEqual(manifest.panels, [
      {
        id: "sql-studio",
        title: "SQL Studio",
        icon: "terminal",
        componentTypes: ["postgres"],
      },
    ]);
    assert.deepEqual(manifest.backend, {
      image: "ghcr.io/moonrakeproject/plugin-postgres:1.2.3",
      port: 8080,
      healthPath: "/health",
    });

    // Backend defaults port: 8080 and healthPath: "/healthz" when omitted
    const defaultedManifest = serializeManifest(
      definePlugin({
        name: "postgres-default-backend",
        version: "1.0.0",
        backend: {
          image: "ghcr.io/moonrakeproject/plugin-postgres:1.0.0",
        },
      }),
    );
    assert.deepEqual(defaultedManifest.backend, {
      image: "ghcr.io/moonrakeproject/plugin-postgres:1.0.0",
      port: 8080,
      healthPath: "/healthz",
    });

    // Synchronous panel visibility via createCanProxy
    const allowedCan = createCanProxy<typeof plugin.actions>(
      new Set(["sql-list-tables"]),
    );
    const deniedCan = createCanProxy<typeof plugin.actions>(
      new Set(["backups-stream"]),
    );
    const panelVisible = panels[0]?.visible;
    assert.ok(panelVisible);
    assert.equal(
      panelVisible({
        can: allowedCan,
        settings: { version: "16", poolSize: 10 },
        component: {
          name: "db",
          type: "postgres",
          project: "acme",
          environment: "prod",
        },
      }),
      true,
    );
    assert.equal(
      panelVisible({
        can: deniedCan,
        settings: { version: "16", poolSize: 10 },
        component: {
          name: "db",
          type: "postgres",
          project: "acme",
          environment: "prod",
        },
      }),
      false,
    );
  });

  it("supports 0-component cross-cutting plugins via defineTarget('*')", async () => {
    const anyComponent = defineTarget("*");
    const plugin = definePlugin({
      name: "diagnostics-kit",
      displayName: "Diagnostics Kit",
      version: "1.0.0",
      actions: {
        inspectLogs: anyComponent.query
          .input(z.object({ limit: z.number().int().min(1).default(50) }))
          .output(z.object({ lines: z.array(z.string()) }))
          .handler(({ input }) => ({ lines: [`fetched ${input.limit}`] })),
      },
    });

    const manifest = serializeManifest(plugin, {
      panels: [
        {
          id: "diagnostics",
          title: "Diagnostics",
          componentTypes: ["*", "postgres/database"],
        },
      ],
    });
    assert.equal(manifest.componentTypes.length, 0);
    assert.equal(manifest.actions.length, 1);
    assert.equal(manifest.actions[0]?.id, "inspect-logs");
    assert.deepEqual(manifest.actions[0]?.componentTypes, ["*"]);

    const caller = createTestCaller(plugin);
    const res = await caller.inspectLogs({});
    assert.deepEqual(res, { lines: ["fetched 50"] });
  });

  it("validates PluginError constructors and rejects invalid plugin/manifest definitions", () => {
    const err1 = new PluginError("NOT_FOUND", "Table missing");
    assert.equal(err1.code, "NOT_FOUND");
    assert.equal(err1.message, "Table missing");

    const cause = new Error("root");
    const err2 = new PluginError({
      code: "CONFLICT",
      message: "Already exists",
      cause,
    });
    assert.equal(err2.code, "CONFLICT");
    assert.equal(err2.cause, cause);

    const anyTarget = defineTarget("*");
    // Duplicate flattened action IDs
    assert.throws(
      () =>
        definePlugin({
          name: "dup-actions",
          version: "1.0.0",
          actions: {
            sqlList: anyTarget.query.handler(() => 1),
            sql: {
              list: anyTarget.query.handler(() => 2),
            },
          },
        }),
      /Duplicate flattened action id "sql-list"/,
    );

    // Unregistered component handle
    const orphan = defineComponent({
      displayName: "Orphan",
      chart: "charts/orphan",
    });
    assert.throws(
      () =>
        definePlugin({
          name: "orphan-plugin",
          version: "1.0.0",
          actions: {
            ping: orphan.query.handler(() => "pong"),
          },
        }),
      /not registered in plugin\.components/,
    );

    // Invalid uiEntry traversal
    assert.throws(
      () =>
        serializeManifest(definePlugin({ name: "bad-ui", version: "1.0.0" }), {
          uiEntry: "../escape.js",
        }),
      /parent directories/,
    );

    // Forbidden K8s RBAC API group
    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "bad-perm",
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
  });
});
