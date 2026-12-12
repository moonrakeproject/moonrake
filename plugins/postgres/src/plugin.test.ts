import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as http from "node:http";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type ActionHandlerContext,
  type AnyUnaryActionDefinition,
  serializeManifest,
} from "@moonrake/plugin";
import { k8sJobs } from "./k8s_jobs.ts";
import { type PgQueryArgs, type PgQueryResult, pgClient } from "./pg_client.ts";
import { plugin, postgresPlugin } from "./plugin.ts";

function createTestContext(
  overrides?: Partial<ActionHandlerContext>,
): ActionHandlerContext {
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
    signal: new AbortController().signal,
    ...overrides,
  };
}

function getUnaryAction(
  target: typeof plugin,
  actionId: string,
): AnyUnaryActionDefinition {
  const found = target.actions.find((a) => a.id === actionId);
  assert.ok(found, `Expected action "${actionId}" to exist`);
  assert.equal(found.streaming, false);
  return found;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = Object.getOwnPropertyDescriptor(value, key)?.value;
      if (entry !== undefined) {
        out[key] = canonicalize(entry);
      }
    }
    return out;
  }
  return value;
}

describe("@moonrake/plugin-postgres", () => {
  it("serializes a valid manifest with declared batch/jobs RBAC permissions", () => {
    const manifest = serializeManifest(plugin);

    assert.equal(manifest.name, "postgres");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.componentTypes.length, 1);

    const st = manifest.componentTypes[0];
    assert.ok(st);
    assert.equal(st.id, "postgres");
    assert.equal(st.schemaVersion, 1);
    assert.equal(st.chart, "charts/postgres");

    const outputNames = st.outputs.map((o) => o.name);
    assert.deepEqual(outputNames, [
      "PGHOST",
      "PGPORT",
      "PGDATABASE",
      "PGUSER",
      "PGPASSWORD",
      "DATABASE_URL",
    ]);
    assert.equal(
      st.outputs.find((o) => o.name === "PGPASSWORD")?.sensitive,
      true,
    );
    assert.equal(
      st.outputs.find((o) => o.name === "DATABASE_URL")?.sensitive,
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
        "query",
        "execute",
        "list-tables",
        "browse-table",
        "backup",
        "list-backups",
      ],
    );
    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["sql-console", "tables"],
    );
  });

  it("keeps .moonrake/snapshots/postgres.schema.json synchronized with settings", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const snapshotPath = join(
      here,
      "..",
      ".moonrake",
      "snapshots",
      "postgres.schema.json",
    );
    const snapshot: unknown = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.ok(
      typeof snapshot === "object" && snapshot !== null && "schema" in snapshot,
    );
    const st = plugin.componentTypes[0];
    assert.ok(st);
    assert.deepEqual(
      canonicalize(Object.getOwnPropertyDescriptor(snapshot, "schema")?.value),
      canonicalize(st.settings.jsonSchema),
    );
  });

  it("executes query, execute, list-tables, and browse-table with injectable PgRunner", async () => {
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

    const ctx = createTestContext();

    // 1. query (readOnly + truncation)
    const queryResult = await getUnaryAction(customPlugin, "query").execute(
      ctx,
      { sql: "SELECT id, total FROM orders", maxRows: 2 },
    );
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

    // 2. execute (mutating, readOnly: false)
    const execResult = await getUnaryAction(customPlugin, "execute").execute(
      ctx,
      { sql: "UPDATE orders SET total = total + 1" },
    );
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

    // 3. list-tables
    const tablesResult = await getUnaryAction(
      customPlugin,
      "list-tables",
    ).execute(ctx, {});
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

    // 4. browse-table (verifies safe identifier quoting)
    const browseResult = await getUnaryAction(
      customPlugin,
      "browse-table",
    ).execute(ctx, {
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
    assert.equal(
      Object.getOwnPropertyDescriptor(browseResult, "totalRows")?.value,
      2,
    );
    assert.equal(pgClient.quoteIdentifier('a"b'), '"a""b"');
  });

  it("creates and lists Kubernetes pg_dump backup Jobs against a mock K8s API server", async () => {
    const createdJobs: Record<string, unknown>[] = [];
    const seenAuthHeaders: (string | undefined)[] = [];
    const seenUrls: string[] = [];

    const server = http.createServer((req, res) => {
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
      server.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const addr = server.address();
      assert.ok(addr !== null && typeof addr !== "string");

      const mockJobsClient = k8sJobs.createClient({
        apiServerUrl: `http://127.0.0.1:${addr.port}`,
        token: "test-sa-token",
        now: () => new Date("2026-04-01T12:00:00Z"),
      });

      const customPlugin = postgresPlugin.create({
        jobsClient: mockJobsClient,
      });
      const ctx = createTestContext();

      const created = await getUnaryAction(customPlugin, "backup").execute(
        ctx,
        { format: "plain", label: "pre-release" },
      );

      assert.deepEqual(created, {
        jobName: "orders-db-backup-pre-release-20260401120000",
        namespace: "acme-prod",
        status: "running",
        format: "plain",
        createdAt: "2026-04-01T12:00:00Z",
        active: 1,
        succeeded: 0,
        failed: 0,
      });

      const listed = await getUnaryAction(customPlugin, "list-backups").execute(
        ctx,
        {},
      );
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
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
