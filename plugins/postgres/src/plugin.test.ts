import assert from "node:assert/strict";
import * as http from "node:http";
import { describe, it } from "node:test";
import { ApiException } from "@kubernetes/client-node";
import {
  createCanProxy,
  PluginError,
  type PluginErrorCode,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import {
  createTestCaller,
  createTestServer,
  type TestActionContextOverrides,
} from "@moonrake/plugin/test";
import { postgres, postgresSettings } from "./component.ts";
import { k8sJobs } from "./k8s_jobs.ts";
import panels from "./panels.ts";
import { type PgQueryArgs, type PgQueryResult, pgClient } from "./pg_client.ts";
import { plugin, postgresPlugin } from "./plugin.ts";

function createTestContextOverrides(
  overrides?: TestActionContextOverrides,
): TestActionContextOverrides {
  return {
    project: "acme",
    environment: "prod",
    namespace: "acme-prod",
    component: "orders-db",
    componentType: "postgres",
    actor: { user: "alice@acme.io", groups: ["editors"] },
    settings: {
      version: "17",
      database: "orders",
      username: "postgres",
      storageSize: "10Gi",
      maxConnections: 100,
      sharedBuffers: "256MB",
      cpu: "500m",
      memory: "512Mi",
    },
    variables: {},
    outputs: {
      PGHOST: "orders-db.acme-prod.svc",
      PGPORT: "5432",
      PGDATABASE: "orders",
      PGUSER: "postgres",
      PGPASSWORD: "secret",
      DATABASE_URL:
        "postgresql://postgres:secret@orders-db.acme-prod.svc:5432/orders",
    },
    ...overrides,
  };
}

describe("@moonrake/plugin-postgres", () => {
  it("serializes a valid manifest with compiled settings schema and declared batch/jobs RBAC permissions", () => {
    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
    });

    assert.equal(manifest.name, "postgres");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.componentTypes.length, 1);

    const ct = manifest.componentTypes[0];
    assert.ok(ct);
    assert.equal(ct.id, "postgres");
    assert.equal(ct.schemaVersion, 1);
    assert.equal(ct.chart, "charts/postgres");

    const dbProp = ct.settingsSchema.properties["database"];
    assert.ok(dbProp);
    assert.equal(dbProp.title, "Database Name");
    assert.equal(dbProp.readOnly, true);
    assert.deepEqual(dbProp.examples, ["app"]);
    assert.equal(dbProp["x-moonrake"]?.group, "Database");
    assert.equal(dbProp["x-moonrake"]?.immutable, undefined);
    assert.equal(dbProp["x-moonrake"]?.widget, undefined);

    const versionProp = ct.settingsSchema.properties["version"];
    assert.ok(versionProp);
    assert.deepEqual(versionProp.enum, ["15", "16", "17"]);
    assert.equal(versionProp["x-moonrake"]?.widget, undefined);
    assert.equal(versionProp["x-moonrake"]?.group, "Engine");

    assert.deepEqual(
      ct.outputs.map((o) => o.name),
      [
        "PGHOST",
        "PGPORT",
        "PGDATABASE",
        "PGUSER",
        "PGPASSWORD",
        "DATABASE_URL",
      ],
    );
    assert.equal(
      ct.outputs.find((o) => o.name === "PGPASSWORD")?.sensitive,
      true,
    );
    assert.equal(
      ct.outputs.find((o) => o.name === "DATABASE_URL")?.sensitive,
      true,
    );

    assert.deepEqual(manifest.declaredPermissions, [
      {
        apiGroups: ["batch"],
        resources: ["jobs"],
        verbs: ["create", "get", "list", "watch"],
      },
    ]);

    assert.deepEqual(
      manifest.actions.map((a) => a.id),
      [
        "sql-query",
        "sql-execute",
        "tables-list",
        "tables-browse",
        "backups-create",
        "backups-list",
      ],
    );
    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["sql-console", "tables"],
    );
  });

  it("evaluates panel visibility via definePanels and createCanProxy", () => {
    const sqlPanel = panels.find((p) => p.id === "sql-console");
    const tablesPanel = panels.find((p) => p.id === "tables");
    assert.ok(sqlPanel?.visible);
    assert.ok(tablesPanel?.visible);

    const baseComponent = {
      name: "orders-db",
      type: "postgres",
      project: "acme",
      environment: "prod",
    };
    const defaultSettings = postgresSettings.parse({});

    const viewerCan = createCanProxy<typeof plugin.actions>(
      new Set(["sql-query", "tables-list"]),
    );
    assert.equal(
      sqlPanel.visible({
        can: viewerCan,
        settings: defaultSettings,
        component: baseComponent,
      }),
      true,
    );
    assert.equal(
      tablesPanel.visible({
        can: viewerCan,
        settings: defaultSettings,
        component: baseComponent,
      }),
      true,
    );

    const restrictedCan = createCanProxy<typeof plugin.actions>(
      new Set(["backups-list"]),
    );
    assert.equal(
      sqlPanel.visible({
        can: restrictedCan,
        settings: defaultSettings,
        component: baseComponent,
      }),
      false,
    );
    assert.equal(
      tablesPanel.visible({
        can: restrictedCan,
        settings: defaultSettings,
        component: baseComponent,
      }),
      false,
    );
  });

  it("executes sql and tables actions through middleware via createTestCaller", async () => {
    const recorded: PgQueryArgs[] = [];
    const customPlugin = postgresPlugin.create({
      pgRunner: {
        async query(args: PgQueryArgs): Promise<PgQueryResult> {
          recorded.push(args);

          if (args.sql.includes("FROM information_schema.tables")) {
            return {
              columns: [
                "table_schema",
                "table_name",
                "table_type",
                "estimated_rows",
              ],
              rows: [
                {
                  table_schema: "public",
                  table_name: "orders",
                  table_type: "BASE TABLE",
                  estimated_rows: "420",
                },
              ],
              rowCount: 1,
              durationMs: 2.1,
              command: "SELECT",
            };
          }

          if (args.sql.includes("FROM information_schema.columns")) {
            return {
              columns: [
                "table_schema",
                "table_name",
                "column_name",
                "data_type",
                "is_nullable",
                "column_default",
                "ordinal_position",
              ],
              rows: [
                {
                  table_schema: "public",
                  table_name: "orders",
                  column_name: "id",
                  data_type: "uuid",
                  is_nullable: "NO",
                  column_default: "gen_random_uuid()",
                  ordinal_position: 1,
                },
              ],
              rowCount: 1,
              durationMs: 1.4,
              command: "SELECT",
            };
          }

          if (args.sql.includes("FROM pg_indexes")) {
            return {
              columns: ["schemaname", "tablename", "indexname", "indexdef"],
              rows: [
                {
                  schemaname: "public",
                  tablename: "orders",
                  indexname: "orders_pkey",
                  indexdef:
                    "CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id)",
                },
              ],
              rowCount: 1,
              durationMs: 1.1,
              command: "SELECT",
            };
          }

          if (args.sql.includes("COUNT(*)")) {
            return {
              columns: ["total_rows"],
              rows: [{ total_rows: "2" }],
              rowCount: 1,
              durationMs: 0.8,
              command: "SELECT",
            };
          }

          return {
            columns: ["id", "total"],
            rows: [
              { id: 1, total: 100 },
              { id: 2, total: 200 },
              { id: 3, total: 300 },
            ],
            rowCount: 3,
            durationMs: 4.5,
            command: args.readOnly ? "SELECT" : "UPDATE",
          };
        },
      },
    });

    const caller = createTestCaller(customPlugin, createTestContextOverrides());

    // 1. sql.query (readOnly + truncation + connection middleware)
    const queryResult = await caller.sql.query({
      sql: "SELECT id, total FROM orders",
      maxRows: 2,
    });
    assert.deepEqual(queryResult, {
      columns: ["id", "total"],
      rows: [
        { id: 1, total: 100 },
        { id: 2, total: 200 },
      ],
      rowCount: 3,
      durationMs: 4.5,
      command: "SELECT",
      truncated: true,
    });
    assert.equal(recorded[0]?.readOnly, true);
    assert.deepEqual(recorded[0]?.connection, {
      connectionString:
        "postgresql://postgres:secret@orders-db.acme-prod.svc:5432/orders",
    });

    // 2. sql.execute (mutating, readOnly: false)
    const execResult = await caller.sql.execute({
      sql: "UPDATE orders SET total = total + 1",
    });
    assert.equal(recorded[1]?.readOnly, false);
    assert.deepEqual(execResult, {
      columns: ["id", "total"],
      rows: [
        { id: 1, total: 100 },
        { id: 2, total: 200 },
        { id: 3, total: 300 },
      ],
      rowCount: 3,
      durationMs: 4.5,
      command: "UPDATE",
    });

    // 3. tables.list
    const tablesResult = await caller.tables.list();
    assert.deepEqual(tablesResult, {
      schemas: [
        {
          name: "public",
          tables: [
            {
              schema: "public",
              name: "orders",
              type: "BASE TABLE",
              estimatedRows: 420,
              columns: [
                {
                  name: "id",
                  dataType: "uuid",
                  nullable: false,
                  defaultValue: "gen_random_uuid()",
                  ordinalPosition: 1,
                },
              ],
              indexes: [
                {
                  name: "orders_pkey",
                  unique: true,
                  definition:
                    "CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id)",
                },
              ],
            },
          ],
        },
      ],
    });

    // 4. tables.browse (verifies safe identifier quoting)
    const browseResult = await caller.tables.browse({
      schema: "public",
      table: 'weird"table',
      limit: 10,
      offset: 20,
      orderBy: "created_at",
      orderDirection: "desc",
    });
    const lastSql = recorded[recorded.length - 1]?.sql ?? "";
    assert.ok(lastSql.includes('"public"."weird""table"'));
    assert.ok(lastSql.includes('ORDER BY "created_at" DESC'));
    assert.deepEqual(recorded[recorded.length - 1]?.params, [10, 20]);
    assert.equal(browseResult.totalRows, 2);
    assert.equal(pgClient.quoteIdentifier('a"b'), '"a""b"');
  });

  it("throws typed PluginError on invalid input and failed K8s API calls", async () => {
    const statusMappings: readonly (readonly [number, PluginErrorCode])[] = [
      [400, "BAD_REQUEST"],
      [401, "UNAUTHORIZED"],
      [403, "FORBIDDEN"],
      [404, "NOT_FOUND"],
      [409, "CONFLICT"],
      [503, "UNAVAILABLE"],
    ];

    for (const [httpStatus, expectedCode] of statusMappings) {
      const customPlugin = postgresPlugin.create({
        pgRunner: {
          async query() {
            throw new Error("should not be reached");
          },
        },
        jobsClient: k8sJobs.createClient({
          batchApi: {
            async createNamespacedJob() {
              throw new ApiException(
                httpStatus,
                `HTTP ${httpStatus}`,
                JSON.stringify({ message: `k8s error ${httpStatus}` }),
                {},
              );
            },
            async listNamespacedJob() {
              throw new ApiException(
                httpStatus,
                `HTTP ${httpStatus}`,
                JSON.stringify({ message: `k8s error ${httpStatus}` }),
                {},
              );
            },
          },
        }),
      });

      const caller = createTestCaller(
        customPlugin,
        createTestContextOverrides(),
      );

      await assert.rejects(
        () => caller.backups.list(),
        (err: unknown) =>
          err instanceof PluginError &&
          err.code === expectedCode &&
          err.message.includes(`k8s error ${httpStatus}`),
      );
      await assert.rejects(
        () => caller.backups.create({ format: "custom" }),
        (err: unknown) =>
          err instanceof PluginError &&
          err.code === expectedCode &&
          err.message.includes(`k8s error ${httpStatus}`),
      );
    }

    const customPlugin = postgresPlugin.create({
      pgRunner: {
        async query() {
          throw new Error("should not be reached");
        },
      },
    });

    const caller = createTestCaller(customPlugin, createTestContextOverrides());

    await assert.rejects(
      () => caller.sql.query({ sql: "   " }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );

    await assert.rejects(
      () => caller.sql.execute({ sql: "\n\t" }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );

    assert.throws(
      () => pgClient.quoteIdentifier(""),
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );

    assert.equal(postgres.displayName, "PostgreSQL");
  });

  it("creates and lists Kubernetes pg_dump backup Jobs over ConnectRPC via createTestServer", async () => {
    const createdJobs: Record<string, unknown>[] = [];
    const seenAuthHeaders: (string | undefined)[] = [];
    const seenUrls: string[] = [];

    const k8sServer = http.createServer((req, res) => {
      seenAuthHeaders.push(req.headers.authorization);
      seenUrls.push(`${req.method ?? "GET"} ${req.url ?? ""}`);

      if (
        req.method === "POST" &&
        req.url === "/apis/batch/v1/namespaces/acme-prod/jobs"
      ) {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const parsed: unknown = JSON.parse(
            Buffer.concat(chunks).toString("utf8"),
          );
          if (typeof parsed === "object" && parsed !== null) {
            const jobObj: Record<string, unknown> = {
              ...parsed,
              metadata: {
                ...(typeof Object.getOwnPropertyDescriptor(parsed, "metadata")
                  ?.value === "object"
                  ? Object.getOwnPropertyDescriptor(parsed, "metadata")?.value
                  : {}),
                creationTimestamp: "2026-04-01T12:00:00Z",
              },
              status: { active: 1 },
            };
            createdJobs.push(jobObj);
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify(jobObj));
          } else {
            res.writeHead(400);
            res.end();
          }
        });
        return;
      }

      if (
        req.method === "GET" &&
        req.url?.startsWith("/apis/batch/v1/namespaces/acme-prod/jobs?")
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            apiVersion: "batch/v1",
            kind: "JobList",
            items: createdJobs,
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => {
      k8sServer.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const addr = k8sServer.address();
      assert.ok(addr !== null && typeof addr !== "string");

      const mockJobsClient = k8sJobs.createClient({
        apiServerUrl: `http://127.0.0.1:${addr.port}`,
        token: "test-sa-token",
        now: () => new Date("2026-04-01T12:00:00Z"),
      });

      const customPlugin = postgresPlugin.create({
        jobsClient: mockJobsClient,
      });

      const testServer = await createTestServer(customPlugin, {
        token: "pg-test-token",
        context: createTestContextOverrides(),
      });

      try {
        const created = await testServer.caller.backups.create({
          format: "plain",
          label: "pre-release",
        });

        assert.deepEqual(created, {
          jobName: "orders-db-backup-pre-release-20260401120000",
          namespace: "acme-prod",
          status: "running",
          format: "plain",
          createdAt: "2026-04-01T12:00:00.000Z",
          active: 1,
          succeeded: 0,
          failed: 0,
        });

        const listed = await testServer.caller.backups.list();
        assert.deepEqual(listed, { backups: [created] });

        assert.deepEqual(seenAuthHeaders, [
          "Bearer test-sa-token",
          "Bearer test-sa-token",
        ]);
        assert.equal(
          seenUrls[0],
          "POST /apis/batch/v1/namespaces/acme-prod/jobs",
        );
        assert.ok(
          seenUrls[1]?.includes(
            encodeURIComponent(
              "moonrake.io/component=orders-db,moonrake.io/backup-type=pg-dump",
            ),
          ),
        );
      } finally {
        await testServer.close();
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        k8sServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
