import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import {
  ActionValidationError,
  compileSettingsSchema,
  createCanProxy,
  createRuntimeOutputRef,
  defineComponent,
  definePanels,
  definePlugin,
  defineTarget,
  JSON_SCHEMA_2020_12,
  type JsonSchemaObject,
  PLUGIN_API_VERSION,
  PluginError,
  type PluginErrorCode,
  resource,
  type StandardSchemaWithJson,
  serializeManifest,
  toActionId,
  toManifestPanels,
  validateWithStandardSchema,
  workload,
} from "../dist/index.js";
import {
  createTestCaller,
  createTestServer,
  testPlugin,
} from "../dist/test.js";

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
      workload: {
        kind: "stateful",
        image: "postgres:{{ .Settings.version }}-alpine",
        ports: [{ name: "pg", port: 5432 }],
        secrets: {
          password: { generate: "alphanumeric", length: 24 },
        },
        volumes: [
          { name: "data", mountPath: "/var/lib/postgresql/data", size: "10Gi" },
        ],
      },
      settings: z.object({
        version: z.enum(["16", "17"]).default("16"),
        poolSize: z.number().int().min(1).default(10),
      }),
      outputs: {
        host: "{{ .ServiceHost }}",
        password: {
          value: "{{ .Secrets.password }}",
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
      capabilities: ["component:read", "jobs:run"],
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
    assert.equal(PLUGIN_API_VERSION, "1.0");
    assert.equal(manifest.pluginApiVersion, PLUGIN_API_VERSION);
    assert.equal(manifest.uiEntry, "ui/index.js");
    assert.deepEqual(manifest.capabilities, ["component:read", "jobs:run"]);
    assert.equal("permissions" in manifest, false);
    assert.equal("declaredPermissions" in manifest, false);
    assert.equal(manifest.componentTypes.length, 1);
    assert.equal(manifest.componentTypes[0]?.id, "postgres");
    assert.equal(manifest.componentTypes[0]?.schemaVersion, 3);
    assert.equal(manifest.componentTypes[0]?.workload.kind, "stateful");
    assert.equal(
      manifest.componentTypes[0]?.workload.image,
      "postgres:{{ .Settings.version }}-alpine",
    );
    assert.deepEqual(manifest.componentTypes[0]?.outputs, [
      { name: "host", value: "{{ .ServiceHost }}" },
      {
        name: "password",
        value: "{{ .Secrets.password }}",
        description: "Superuser password",
        sensitive: true,
      },
    ]);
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
      uiEntry: "entry.js",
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
      workload: { kind: "stateless", image: "nginx:alpine" },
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

    // Invalid uiEntry traversal, ".", leading "/", and backslashes
    assert.throws(
      () =>
        serializeManifest(definePlugin({ name: "bad-ui", version: "1.0.0" }), {
          uiEntry: "../escape.js",
        }),
      /parent directories/,
    );
    assert.throws(
      () =>
        serializeManifest(definePlugin({ name: "bad-ui", version: "1.0.0" }), {
          uiEntry: ".",
        }),
      /"\."/,
    );
    assert.throws(
      () =>
        serializeManifest(definePlugin({ name: "bad-ui", version: "1.0.0" }), {
          uiEntry: "/abs/entry.js",
        }),
      /relative path/,
    );
    assert.throws(
      () =>
        serializeManifest(definePlugin({ name: "bad-ui", version: "1.0.0" }), {
          uiEntry: "ui\\entry.js",
        }),
      /forward slashes/,
    );

    // Panels without uiEntry rejected
    assert.throws(
      () =>
        serializeManifest(
          definePlugin({ name: "no-ui-entry", version: "1.0.0" }),
          {
            panels: [
              { id: "overview", title: "Overview", componentTypes: ["*"] },
            ],
          },
        ),
      /requires "uiEntry"/,
    );

    // Backend image & healthPath validation
    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "bad-backend-empty",
            version: "1.0.0",
            backend: {},
          }),
        ),
      /backend\.image is required/,
    );
    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "bad-backend-latest",
            version: "1.0.0",
            backend: { image: "ghcr.io/org/plugin:latest" },
          }),
        ),
      /:latest/,
    );
    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "bad-backend-untagged",
            version: "1.0.0",
            backend: { image: "ghcr.io/org/plugin" },
          }),
        ),
      /explicit version tag/,
    );
    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "bad-backend-health",
            version: "1.0.0",
            backend: {
              image: "ghcr.io/org/plugin:1.0.0",
              healthPath: "healthz",
            },
          }),
        ),
      /start with '\/'/,
    );
    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "bad-backend-health-ws",
            version: "1.0.0",
            backend: {
              image: "ghcr.io/org/plugin:1.0.0",
              healthPath: "/health z",
            },
          }),
        ),
      /no whitespace/,
    );

    // Digest-pinned backend image is accepted
    const digestManifest = serializeManifest(
      definePlugin({
        name: "digest-backend",
        version: "1.0.0",
        backend: {
          image:
            "ghcr.io/org/plugin@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        },
      }),
    );
    assert.equal(
      digestManifest.backend?.image,
      "ghcr.io/org/plugin@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );

    // Invalid & duplicate capabilities rejected
    const badCapPlugin = definePlugin({
      name: "dup-cap",
      version: "1.0.0",
      capabilities: ["component:read", "component:read"],
    });
    assert.throws(
      () => serializeManifest(badCapPlugin),
      /Duplicate capability "component:read"/,
    );

    // Invalid workload specs & empty output values rejected
    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "bad-workload-image",
            version: "1.0.0",
            components: {
              app: defineComponent({
                displayName: "App",
                workload: { kind: "stateless", image: "   " },
              }),
            },
          }),
        ),
      /workload\.image must be non-empty/,
    );

    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "bad-probe",
            version: "1.0.0",
            components: {
              app: defineComponent({
                displayName: "App",
                workload: {
                  kind: "stateless",
                  image: "nginx:alpine",
                  probes: {
                    readiness: {},
                  },
                },
              }),
            },
          }),
        ),
      /must specify exactly one of httpGet, tcpSocket, or exec/,
    );

    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "bad-output",
            version: "1.0.0",
            components: {
              app: defineComponent({
                displayName: "App",
                workload: { kind: "stateless", image: "nginx:alpine" },
                outputs: {
                  HOST: "   ",
                },
              }),
            },
          }),
        ),
      /output "HOST" value must be non-empty/,
    );
  });
});

describe("PluginError static helpers", () => {
  it("maps HTTP statuses with PluginError.fromHttpStatus", () => {
    const cases: readonly (readonly [number, PluginErrorCode])[] = [
      [400, "BAD_REQUEST"],
      [422, "BAD_REQUEST"],
      [401, "UNAUTHORIZED"],
      [403, "FORBIDDEN"],
      [404, "NOT_FOUND"],
      [409, "CONFLICT"],
      [412, "PRECONDITION_FAILED"],
      [429, "UNAVAILABLE"],
      [502, "UNAVAILABLE"],
      [503, "UNAVAILABLE"],
      [504, "UNAVAILABLE"],
      [500, "INTERNAL"],
      [418, "INTERNAL"],
    ];

    for (const [status, expectedCode] of cases) {
      const cause = new Error(`http-${status}`);
      const err = PluginError.fromHttpStatus(status, `HTTP ${status}`, {
        cause,
      });
      assert.ok(err instanceof PluginError);
      assert.equal(err.code, expectedCode);
      assert.equal(err.message, `HTTP ${status}`);
      assert.equal(err.cause, cause);
    }
  });

  it("normalizes unknown errors with PluginError.fromError", () => {
    // 1. Preserves existing PluginError instance directly
    const existing = new PluginError("FORBIDDEN", "Access denied");
    assert.strictEqual(PluginError.fromError(existing, "fallback"), existing);

    // 2. Maps network error codes to UNAVAILABLE
    const networkCodes = [
      "ECONNREFUSED",
      "ENOTFOUND",
      "ETIMEDOUT",
      "EHOSTUNREACH",
      "ECONNRESET",
      "EAI_AGAIN",
    ];
    for (const code of networkCodes) {
      const raw = Object.assign(new Error(`net ${code}`), { code });
      const err = PluginError.fromError(raw, "Network failure");
      assert.equal(err.code, "UNAVAILABLE");
      assert.equal(err.message, `net ${code}`);
      assert.equal(err.cause, raw);
    }

    // Also handles fetch-style nested cause network errors
    const nestedNetErr = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
      }),
    });
    const mappedNested = PluginError.fromError(nestedNetErr);
    assert.equal(mappedNested.code, "UNAVAILABLE");
    assert.equal(mappedNested.message, "fetch failed");
    assert.equal(mappedNested.cause, nestedNetErr);

    // 3. Maps HTTP status / statusCode / httpStatus / $metadata.httpStatusCode
    const statusErr = { status: 404, message: "Bucket not found" };
    const mappedStatus = PluginError.fromError(statusErr);
    assert.equal(mappedStatus.code, "NOT_FOUND");
    assert.equal(mappedStatus.message, "Bucket not found");
    assert.equal(mappedStatus.cause, statusErr);

    const statusCodeErr = { statusCode: 409, message: "Index exists" };
    const mappedStatusCode = PluginError.fromError(statusCodeErr);
    assert.equal(mappedStatusCode.code, "CONFLICT");
    assert.equal(mappedStatusCode.message, "Index exists");
    assert.equal(mappedStatusCode.cause, statusCodeErr);

    const httpStatusErr = { httpStatus: 422, message: "Invalid payload" };
    const mappedHttpStatus = PluginError.fromError(httpStatusErr);
    assert.equal(mappedHttpStatus.code, "BAD_REQUEST");
    assert.equal(mappedHttpStatus.message, "Invalid payload");
    assert.equal(mappedHttpStatus.cause, httpStatusErr);

    const awsErr = {
      $metadata: { httpStatusCode: 403 },
      message: "AccessDenied",
    };
    const mappedAws = PluginError.fromError(awsErr);
    assert.equal(mappedAws.code, "FORBIDDEN");
    assert.equal(mappedAws.message, "AccessDenied");
    assert.equal(mappedAws.cause, awsErr);

    // Uses fallbackMessage when error object has no message
    const bareStatusErr = { status: 503 };
    const mappedBare = PluginError.fromError(
      bareStatusErr,
      "Service unavailable",
    );
    assert.equal(mappedBare.code, "UNAVAILABLE");
    assert.equal(mappedBare.message, "Service unavailable");
    assert.equal(mappedBare.cause, bareStatusErr);

    // 4. Falls back to INTERNAL for unknown errors
    const generic = new Error("boom");
    const mappedGeneric = PluginError.fromError(generic, "fallback");
    assert.equal(mappedGeneric.code, "INTERNAL");
    assert.equal(mappedGeneric.message, "boom");
    assert.equal(mappedGeneric.cause, generic);

    const nonError = { detail: 42 };
    const mappedFallback = PluginError.fromError(nonError, "Fallback failure");
    assert.equal(mappedFallback.code, "INTERNAL");
    assert.equal(mappedFallback.message, "Fallback failure");
    assert.equal(mappedFallback.cause, nonError);

    const mappedNull = PluginError.fromError(null);
    assert.equal(mappedNull.code, "INTERNAL");
    assert.equal(mappedNull.message, "Unexpected plugin error");
    assert.equal(mappedNull.cause, null);
  });

  it("normalizes Kubernetes ApiException, Keycloak NetworkError, MeilisearchApiError, Abort/Timeout, and Redis/Valkey errors", () => {
    // 1. @kubernetes/client-node ApiException (numeric code 100..599 + JSON/Buffer/object body.message)
    const k8sJsonBodyErr = Object.assign(
      new Error("HTTP-Code: 404\nMessage: An error occurred\nBody: ..."),
      {
        code: 404,
        body: JSON.stringify({
          kind: "Status",
          message: 'pods "web-0" not found',
          code: 404,
        }),
      },
    );
    const mappedK8sJson = PluginError.fromError(k8sJsonBodyErr);
    assert.equal(mappedK8sJson.code, "NOT_FOUND");
    assert.equal(mappedK8sJson.message, 'pods "web-0" not found');
    assert.equal(mappedK8sJson.cause, k8sJsonBodyErr);

    const k8sBufferBodyErr = Object.assign(new Error("HTTP-Code: 403"), {
      code: 403,
      body: Buffer.from(
        JSON.stringify({ message: "secrets is forbidden: RBAC denied" }),
        "utf8",
      ),
    });
    const mappedK8sBuffer = PluginError.fromError(k8sBufferBodyErr);
    assert.equal(mappedK8sBuffer.code, "FORBIDDEN");
    assert.equal(mappedK8sBuffer.message, "secrets is forbidden: RBAC denied");
    assert.equal(mappedK8sBuffer.cause, k8sBufferBodyErr);

    const k8sObjBodyErr = {
      code: 409,
      body: { message: 'configmaps "cfg" already exists' },
      message: "HTTP-Code: 409",
    };
    const mappedK8sObj = PluginError.fromError(k8sObjBodyErr);
    assert.equal(mappedK8sObj.code, "CONFLICT");
    assert.equal(mappedK8sObj.message, 'configmaps "cfg" already exists');
    assert.equal(mappedK8sObj.cause, k8sObjBodyErr);

    // Out-of-range numeric code is not treated as an HTTP status
    const nonHttpNumericCode = Object.assign(new Error("driver error"), {
      code: 42,
    });
    const mappedNonHttpCode = PluginError.fromError(nonHttpNumericCode);
    assert.equal(mappedNonHttpCode.code, "INTERNAL");
    assert.equal(mappedNonHttpCode.message, "driver error");

    // 2. @keycloak/keycloak-admin-client NetworkError (response.status + responseData.errorMessage)
    const keycloakErr = Object.assign(
      new Error("Network response was not OK."),
      {
        response: { status: 409 },
        responseData: { errorMessage: "User exists with same username" },
      },
    );
    const mappedKeycloak = PluginError.fromError(keycloakErr);
    assert.equal(mappedKeycloak.code, "CONFLICT");
    assert.equal(mappedKeycloak.message, "User exists with same username");
    assert.equal(mappedKeycloak.cause, keycloakErr);

    // 3. meilisearch MeilisearchApiError (response.status + cause.message)
    const meiliErr = Object.assign(new Error("MeilisearchApiError"), {
      response: { status: 404 },
      cause: {
        message: "Index `movies` not found.",
        code: "index_not_found",
      },
    });
    const mappedMeili = PluginError.fromError(meiliErr);
    assert.equal(mappedMeili.code, "NOT_FOUND");
    assert.equal(mappedMeili.message, "Index `movies` not found.");
    assert.equal(mappedMeili.cause, meiliErr);

    // response.status fallback to err.message when neither responseData.errorMessage nor cause.message is set
    const genericRespErr = Object.assign(new Error("Invalid API key"), {
      response: { status: 401 },
    });
    const mappedGenericResp = PluginError.fromError(genericRespErr);
    assert.equal(mappedGenericResp.code, "UNAUTHORIZED");
    assert.equal(mappedGenericResp.message, "Invalid API key");

    // 4. AbortError / TimeoutError -> UNAVAILABLE
    const abortErr = new DOMException(
      "The operation was aborted",
      "AbortError",
    );
    const mappedAbort = PluginError.fromError(abortErr);
    assert.equal(mappedAbort.code, "UNAVAILABLE");
    assert.equal(mappedAbort.message, "The operation was aborted");
    assert.equal(mappedAbort.cause, abortErr);

    const timeoutErr = new DOMException(
      "The operation timed out",
      "TimeoutError",
    );
    const mappedTimeout = PluginError.fromError(timeoutErr);
    assert.equal(mappedTimeout.code, "UNAVAILABLE");
    assert.equal(mappedTimeout.message, "The operation timed out");
    assert.equal(mappedTimeout.cause, timeoutErr);

    const wrappedTimeout = new Error("request failed", {
      cause: new DOMException("signal timed out", "TimeoutError"),
    });
    const mappedWrappedTimeout = PluginError.fromError(wrappedTimeout);
    assert.equal(mappedWrappedTimeout.code, "UNAVAILABLE");
    assert.equal(mappedWrappedTimeout.message, "request failed");

    // 5. Redis / Valkey auth and loading errors
    const wrongPassErr = new Error(
      "WRONGPASS invalid username-password pair or user is disabled.",
    );
    const mappedWrongPass = PluginError.fromError(wrongPassErr);
    assert.equal(mappedWrongPass.code, "UNAUTHORIZED");
    assert.equal(
      mappedWrongPass.message,
      "WRONGPASS invalid username-password pair or user is disabled.",
    );
    assert.equal(mappedWrongPass.cause, wrongPassErr);

    const noAuthErr = new Error("NOAUTH Authentication required.");
    const mappedNoAuth = PluginError.fromError(noAuthErr);
    assert.equal(mappedNoAuth.code, "UNAUTHORIZED");
    assert.equal(mappedNoAuth.message, "NOAUTH Authentication required.");

    const loadingErr = new Error(
      "LOADING Redis is loading the dataset in memory",
    );
    const mappedLoading = PluginError.fromError(loadingErr);
    assert.equal(mappedLoading.code, "UNAVAILABLE");
    assert.equal(
      mappedLoading.message,
      "LOADING Redis is loading the dataset in memory",
    );

    const unrelatedLowercase = new Error("failed loading local file");
    const mappedUnrelated = PluginError.fromError(unrelatedLowercase);
    assert.equal(mappedUnrelated.code, "INTERNAL");
  });
});

describe("action context helpers (serviceHost and requireOutput)", () => {
  const buildPlugin = () => {
    const cache = defineComponent({
      displayName: "Cache",
      workload: { kind: "stateful", image: "valkey/valkey:8-alpine" },
      outputs: {
        endpoint: "{{ .ServiceHost }}:6379",
        password: {
          value: "{{ .Secrets.password }}",
          sensitive: true,
        },
      },
    });

    return definePlugin({
      name: "cache-helper-test",
      version: "1.0.0",
      components: { cache },
      actions: {
        inspect: cache.query.handler(({ ctx }) => ({
          serviceHost: ctx.serviceHost,
          endpoint: ctx.requireOutput("endpoint"),
        })),
        getHostOnly: cache.query.handler(({ ctx }) => ({
          serviceHost: ctx.serviceHost,
        })),
        getPassword: cache.query.handler(({ ctx }) => ({
          password: ctx.requireOutput("password"),
        })),
      },
    });
  };

  it("populates serviceHost and requireOutput in createTestCaller", async () => {
    const plugin = buildPlugin();

    const caller = createTestCaller(plugin, {
      namespace: "acme-prod",
      component: "redis-main",
      outputs: {
        endpoint: "  redis-main.acme-prod.svc:6379  ",
        password: "   ",
      },
    });

    assert.deepEqual(await caller.inspect(), {
      serviceHost: "redis-main.acme-prod.svc",
      endpoint: "redis-main.acme-prod.svc:6379",
    });

    // Whitespace-only output throws PRECONDITION_FAILED
    await assert.rejects(
      () => caller.getPassword(),
      (err: unknown) =>
        err instanceof PluginError &&
        err.code === "PRECONDITION_FAILED" &&
        err.message === 'Component output "password" is not ready yet',
    );

    // Missing component or namespace yields empty serviceHost; missing output throws PRECONDITION_FAILED
    const emptyCaller = createTestCaller(plugin, {
      namespace: "acme-prod",
      component: "",
      outputs: {},
    });
    assert.deepEqual(await emptyCaller.getHostOnly(), { serviceHost: "" });
    await assert.rejects(
      () => emptyCaller.inspect(),
      (err: unknown) =>
        err instanceof PluginError &&
        err.code === "PRECONDITION_FAILED" &&
        err.message === 'Component output "endpoint" is not ready yet',
    );

    const emptyNsCaller = createTestCaller(plugin, {
      namespace: "",
      component: "redis-main",
    });
    assert.deepEqual(await emptyNsCaller.getHostOnly(), { serviceHost: "" });
  });

  it("populates serviceHost and requireOutput in ConnectRPC plugin server", async () => {
    const plugin = buildPlugin();

    const srv = await createTestServer(plugin, {
      context: {
        namespace: "demo-staging",
        component: "valkey",
        outputs: { endpoint: " valkey.demo-staging.svc:6379 " },
      },
    });

    try {
      assert.deepEqual(await srv.caller.inspect(), {
        serviceHost: "valkey.demo-staging.svc",
        endpoint: "valkey.demo-staging.svc:6379",
      });

      await assert.rejects(
        () => srv.caller.getPassword(),
        (err: unknown) =>
          err instanceof ConnectError &&
          err.code === Code.FailedPrecondition &&
          err.rawMessage === 'Component output "password" is not ready yet',
      );
    } finally {
      await srv[Symbol.asyncDispose]();
    }
  });
});

describe("streaming lifecycle, settings validation, and createCanProxy safety", () => {
  it("starts streams lazily, aborts child signal on early return without deadlocking, and runs cleanup", async () => {
    const lifecycle: string[] = [];
    const target = defineTarget("*").use(async ({ next }) => {
      lifecycle.push("mw:enter");
      try {
        return await next({});
      } finally {
        lifecycle.push("mw:exit");
      }
    });

    const plugin = definePlugin({
      name: "stream-abort-test",
      version: "1.0.0",
      actions: {
        watch: target.stream.handler(async function* ({ ctx }) {
          lifecycle.push("handler:start");
          yield { event: "first", data: { ok: true } };
          await new Promise<void>((resolve) => {
            if (ctx.signal.aborted) {
              resolve();
              return;
            }
            ctx.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
          lifecycle.push("handler:aborted");
        }),
      },
    });

    const caller = createTestCaller(plugin);

    // Calling without iterating must not eagerly start middleware or handler
    const unstarted = caller.watch();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(lifecycle, []);
    // Calling return() on unstarted iterator resolves immediately
    const iter = unstarted[Symbol.asyncIterator]();
    assert.deepEqual(await iter.return?.(), { value: undefined, done: true });
    assert.deepEqual(lifecycle, []);

    // Breaking out while handler is blocked on ctx.signal aborts and completes cleanup
    for await (const ev of caller.watch()) {
      assert.equal(ev.event, "first");
      break;
    }
    assert.deepEqual(lifecycle, [
      "mw:enter",
      "handler:start",
      "handler:aborted",
      "mw:exit",
    ]);
  });

  it("rejects invalid component settings instead of silently swallowing schema errors", async () => {
    const comp = defineComponent({
      displayName: "Validated",
      workload: { kind: "stateless", image: "nginx:alpine" },
      settings: z.object({
        replicas: z.number().int().min(1).default(1),
      }),
    });

    const plugin = definePlugin({
      name: "settings-validation-test",
      version: "1.0.0",
      components: { comp },
      actions: {
        inspect: comp.query.handler(({ ctx }) => ({
          replicas: ctx.settings.replicas,
        })),
      },
    });

    // Valid partial settings apply defaults
    const okCaller = createTestCaller(plugin, { settings: {} });
    assert.deepEqual(await okCaller.inspect(), { replicas: 1 });

    // Invalid settings throw ActionValidationError("settings")
    const badCaller = createTestCaller(plugin, {
      settings: { replicas: "not-a-number" },
    });
    await assert.rejects(
      () => badCaller.inspect(),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "settings",
    );
  });

  it("validates action context settings against top-level and provision-specific settings schemas", async () => {
    const valkeySettings = z.object({
      version: z.enum(["8.1", "8.0"]).default("8.1"),
      memoryMb: z.number().int().min(32).default(256),
    });

    const redisSettings = z.object({
      version: z.enum(["7.4", "7.2"]).default("7.4"),
      memoryMb: z.number().int().min(32).default(256),
    });

    const operatorSettings = z.object({
      version: z.enum(["7.0.15", "7.2.5"]).default("7.2.5"),
      clusterSize: z.number().int().min(1).max(5).default(3),
    });

    const kv = defineComponent({
      displayName: "Key-Value",
      settings: valkeySettings,
      provision: [
        resource.kv({
          id: "core",
          settings: valkeySettings,
        }),
        workload({
          id: "redis",
          kind: "stateful",
          image: "redis:{{ .settings.version }}-alpine",
          settings: redisSettings,
        }),
        {
          id: "redis-operator",
          runtime: "kubernetes",
          config: { type: "manifests", manifests: ["redis.yaml"] },
          settings: operatorSettings,
        },
      ],
    });

    const plugin = definePlugin({
      name: "provision-settings-validation-test",
      version: "1.0.0",
      components: { kv },
      actions: {
        inspect: kv.query.handler(({ ctx }) => ({
          settings: { ...ctx.settings },
        })),
        watch: kv.stream.handler(async function* ({ ctx }) {
          yield { event: "snapshot", data: { ...ctx.settings } };
        }),
      },
    });

    // 1. Matches top-level settingsSchema and applies defaults
    const topLevelCaller = createTestCaller(plugin, {
      settings: { version: "8.0" },
    });
    assert.deepEqual(await topLevelCaller.inspect(), {
      settings: { version: "8.0", memoryMb: 256 },
    });

    // 2. Matches first distinct provision schema (redis) even though it fails top-level enum
    const redisCaller = createTestCaller(plugin, {
      settings: { version: "7.4" },
    });
    assert.deepEqual(await redisCaller.inspect(), {
      settings: { version: "7.4", memoryMb: 256 },
    });

    // 3. Matches second distinct provision schema (redis-operator) on both unary and stream actions
    const operatorCaller = createTestCaller(plugin, {
      settings: { version: "7.2.5", clusterSize: 5 },
    });
    assert.deepEqual(await operatorCaller.inspect(), {
      settings: { version: "7.2.5", clusterSize: 5 },
    });
    const streamData: unknown[] = [];
    for await (const ev of operatorCaller.watch()) {
      streamData.push(ev.data);
    }
    assert.deepEqual(streamData, [{ version: "7.2.5", clusterSize: 5 }]);

    // 4. Fails with ActionValidationError("settings") when matching neither top-level nor any provision schema
    const invalidCaller = createTestCaller(plugin, {
      settings: { version: "99.99" },
    });
    await assert.rejects(
      () => invalidCaller.inspect(),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "settings",
    );
    await assert.rejects(
      async () => {
        for await (const _ev of invalidCaller.watch()) {
          // should fail before yielding
        }
      },
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "settings",
    );
  });

  it("validates provision-specific schemas when top-level settings schema is omitted", async () => {
    const provASchema = z.object({
      engine: z.literal("alpha"),
      replicas: z.number().int().min(1).default(2),
    });

    const provBSchema = z.object({
      engine: z.literal("beta"),
      endpoint: z.string().min(1),
    });

    const comp = defineComponent({
      displayName: "ProvisionOnlySettings",
      provision: [
        workload({
          id: "alpha",
          kind: "stateless",
          image: "alpha:1",
          settings: provASchema,
        }),
        workload({
          id: "beta",
          kind: "stateless",
          image: "beta:1",
          settings: provBSchema,
        }),
      ],
    });

    const plugin = definePlugin({
      name: "provision-only-settings-test",
      version: "1.0.0",
      components: { comp },
      actions: {
        inspect: comp.query.handler(({ ctx }) => ({
          settings: { ...ctx.settings },
        })),
      },
    });

    // Matches first provision schema and applies defaults
    const alphaCaller = createTestCaller(plugin, {
      settings: { engine: "alpha" },
    });
    assert.deepEqual(await alphaCaller.inspect(), {
      settings: { engine: "alpha", replicas: 2 },
    });

    // Matches second provision schema
    const betaCaller = createTestCaller(plugin, {
      settings: { engine: "beta", endpoint: "https://beta.internal" },
    });
    assert.deepEqual(await betaCaller.inspect(), {
      settings: { engine: "beta", endpoint: "https://beta.internal" },
    });

    // Fails with ActionValidationError("settings") when no provision schema matches
    const invalidCaller = createTestCaller(plugin, {
      settings: { engine: "gamma" },
    });
    await assert.rejects(
      () => invalidCaller.inspect(),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "settings",
    );
  });

  it("createCanProxy is safe with Promise.resolve and JSON serialization", async () => {
    const can = createCanProxy(new Set(["sql-query"]));
    const resolved = await Promise.resolve(can);
    assert.strictEqual(resolved, can);
    assert.equal(Reflect.get(can, "then"), undefined);
    assert.equal(Reflect.get(can, "catch"), undefined);
    assert.equal(Reflect.get(can, "finally"), undefined);
    assert.equal(Reflect.get(can, "toJSON"), undefined);
  });
});

describe("provision array, core resources, and runtime output refs", () => {
  it("serializes multi-provider provisions and validates duplicate IDs", () => {
    const db = defineComponent({
      displayName: "Postgres",
      settings: z.object({
        version: z.string().default("17"),
        database: z.string().default("app"),
      }),
      provision: [
        {
          id: "cnpg",
          displayName: "CloudNativePG",
          runtime: "kubernetes",
          config: {
            type: "manifests",
            manifests: ["cnpg.yaml"],
          },
          outputs: {
            PGPASSWORD: createRuntimeOutputRef({
              runtime: "kubernetes",
              ref: {
                fromSecret: { name: "{{ .instance }}-app", key: "password" },
              },
              sensitive: true,
            }),
          },
        },
        resource.database({
          id: "core",
          displayName: "Standard",
          engine: "postgres",
          version: "{{ .settings.version }}",
          database: "{{ .settings.database }}",
        }),
        workload({
          id: "custom",
          kind: "stateful",
          image: "postgres:17-alpine",
        }),
      ],
      outputs: {
        PGHOST: "{{ .resource.host }}",
        PGPORT: "{{ .resource.port }}",
        PGPASSWORD: { value: "{{ .resource.password }}", sensitive: true },
        DATABASE_URL: { value: "{{ .resource.url }}", sensitive: true },
      },
    });

    const plugin = definePlugin({
      name: "multi-pg",
      version: "1.0.0",
      components: { postgres: db },
    });

    const manifest = serializeManifest(plugin);
    assert.equal(manifest.componentTypes.length, 1);
    const ct = manifest.componentTypes[0];
    assert.ok(ct !== undefined);
    assert.equal(ct.workload, undefined);
    assert.equal(ct.provisions?.length, 3);
    assert.equal(ct.provisions?.[0]?.id, "cnpg");
    assert.equal(ct.provisions?.[0]?.runtime, "kubernetes");
    assert.deepEqual(ct.provisions?.[0]?.outputs?.[0]?.backends, {
      kubernetes: {
        fromSecret: { name: "{{ .instance }}-app", key: "password" },
      },
    });
    assert.equal(ct.provisions?.[1]?.resource?.kind, "database");
    assert.equal(ct.provisions?.[1]?.resource?.database?.engine, "postgres");
    assert.equal(ct.provisions?.[2]?.workload?.image, "postgres:17-alpine");

    // Duplicate effective provision IDs are rejected
    assert.throws(
      () =>
        serializeManifest(
          definePlugin({
            name: "dup-prov",
            version: "1.0.0",
            components: {
              cache: defineComponent({
                displayName: "Cache",
                provision: [resource.kv(), resource.kv()],
              }),
            },
          }),
        ),
      /Duplicate provision id "kv"/,
    );
  });

  it("renders core resources and .resource.* outputs in testPlugin", () => {
    const plugin = definePlugin({
      name: "core-test",
      version: "1.0.0",
      components: {
        postgres: defineComponent({
          displayName: "PostgreSQL",
          settings: z.object({
            version: z.string().default("17"),
            database: z.string().default("mydb"),
          }),
          provision: [
            resource.database({
              engine: "postgres",
              version: "{{ .settings.version }}",
              database: "{{ .settings.database }}",
            }),
          ],
          outputs: {
            PGHOST: "{{ .resource.host }}",
            PGPORT: "{{ .resource.port }}",
            PGDATABASE: "{{ .resource.database }}",
            PGPASSWORD: { value: "{{ .resource.password }}", sensitive: true },
            DATABASE_URL: { value: "{{ .resource.url }}", sensitive: true },
          },
        }),
        cache: defineComponent({
          displayName: "Cache",
          provision: [resource.kv({ persistence: "none" })],
          outputs: {
            VALKEY_URL: { value: "{{ .resource.url }}", sensitive: true },
          },
        }),
        storage: defineComponent({
          displayName: "Object Storage",
          provision: [resource.objectStorage({ region: "eu-central-1" })],
          outputs: {
            S3_ENDPOINT: "{{ .resource.endpoint }}",
            S3_REGION: "{{ .resource.region }}",
            S3_ACCESS_KEY_ID: {
              value: "{{ .resource.accessKeyId }}",
              sensitive: true,
            },
          },
        }),
      },
    });

    const harness = testPlugin(plugin);
    harness.validate();

    const pg = harness.component("postgres");
    assert.equal(pg.workload.image, "postgres:17-alpine");
    assert.equal(pg.outputs.PGDATABASE, "mydb");
    assert.equal(pg.outputs.PGPORT, "5432");
    assert.ok(pg.outputs.PGPASSWORD.length === 32);
    assert.ok(
      pg.outputs.DATABASE_URL.startsWith(
        `postgresql://postgres:${pg.outputs.PGPASSWORD}@`,
      ),
    );

    const kv = harness.component("cache");
    assert.equal(kv.workload.image, "valkey/valkey:8-alpine");
    assert.ok(kv.outputs.VALKEY_URL.startsWith("redis://:"));

    const s3 = harness.component("storage");
    assert.deepEqual(s3.workload.ports, [
      { name: "s3", port: 8333, protocol: "TCP" },
    ]);
    assert.equal(s3.outputs.S3_REGION, "eu-central-1");
    assert.ok(s3.outputs.S3_ENDPOINT.includes(":8333"));
    assert.equal(s3.outputs.S3_ACCESS_KEY_ID.length, 20);
  });
});
