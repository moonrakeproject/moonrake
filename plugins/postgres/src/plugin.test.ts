import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ActionValidationError,
  createCanProxy,
  PluginError,
  type PluginErrorCode,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import {
  createMemoryPlatform,
  createTestCaller,
  createTestServer,
  type TestActionContextOverrides,
} from "@moonrake/plugin/test";
import { postgres } from "./components/postgres/index.ts";
import { postgresSettings } from "./components/postgres/settings.ts";
import panels from "./panels.ts";
import { plugin } from "./plugin.ts";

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
    settings: postgresSettings.parse({ database: "orders" }),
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
  it("serializes a valid manifest with declarative workload, outputs, and jobs:run capability", () => {
    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
      uiEntry: "entry.js",
    });

    assert.equal(manifest.name, "postgres");
    assert.equal(manifest.version, "0.1.0");
    assert.deepEqual(manifest.backend, {
      image: "ghcr.io/moonrakeproject/plugin-postgres-backend:0.1.0",
      port: 8080,
      healthPath: "/healthz",
    });
    assert.deepEqual(manifest.capabilities, ["jobs:run"]);
    assert.equal(manifest.componentTypes.length, 1);

    const ct = manifest.componentTypes[0];
    assert.ok(ct);
    assert.equal(ct.id, "postgres");
    assert.equal(ct.icon, "database");
    assert.equal(ct.schemaVersion, 1);
    assert.equal(ct.workload.kind, "stateful");
    assert.equal(ct.workload.image, "postgres:{{ .settings.version }}-alpine");
    assert.deepEqual(ct.workload.ports, [{ name: "postgres", port: 5432 }]);
    assert.deepEqual(ct.workload.secrets, {
      password: { generate: "alphanumeric", length: 32 },
    });
    assert.deepEqual(ct.workload.volumes, [
      {
        name: "data",
        mountPath: "/var/lib/postgresql/data",
        size: "{{ .settings.storageSize }}",
      },
    ]);

    const dbProp = ct.settingsSchema.properties["database"];
    assert.ok(dbProp);
    assert.equal(dbProp.title, "Database Name");
    assert.equal(dbProp.readOnly, true);
    assert.deepEqual(dbProp.examples, ["app"]);
    assert.equal(dbProp["x-moonrake"]?.group, "Database");

    const versionProp = ct.settingsSchema.properties["version"];
    assert.ok(versionProp);
    assert.deepEqual(versionProp.enum, ["15", "16", "17"]);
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
      ct.outputs.find((o) => o.name === "PGHOST")?.value,
      "{{ .service.host }}",
    );
    assert.equal(
      ct.outputs.find((o) => o.name === "PGPORT")?.value,
      "{{ .service.port.postgres }}",
    );
    assert.equal(
      ct.outputs.find((o) => o.name === "PGPASSWORD")?.sensitive,
      true,
    );
    assert.equal(
      ct.outputs.find((o) => o.name === "DATABASE_URL")?.sensitive,
      true,
    );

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
    assert.equal(postgres.displayName, "PostgreSQL");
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

  it("creates and lists pg_dump backup jobs via ctx.platform.jobs over ConnectRPC", async () => {
    const platform = createMemoryPlatform({
      jobs: [
        {
          name: "backup-existing",
          jobName: "orders-db-backup-existing",
          phase: "Succeeded",
          labels: { format: "custom" },
          createdAt: "2026-04-01T10:00:00.000Z",
          startedAt: "2026-04-01T10:00:02.000Z",
          completedAt: "2026-04-01T10:00:15.000Z",
          active: 0,
          succeeded: 1,
          failed: 0,
        },
      ],
    });

    const server = await createTestServer(plugin, {
      token: "pg-unit-token",
      platform,
      context: createTestContextOverrides({
        settings: postgresSettings.parse({ version: "16", database: "orders" }),
      }),
    });

    try {
      const before = await server.caller.backups.list();
      assert.equal(before.backups.length, 1);
      assert.equal(before.backups[0]?.jobName, "orders-db-backup-existing");
      assert.equal(before.backups[0]?.status, "succeeded");
      assert.equal(before.backups[0]?.format, "custom");

      const created = await server.caller.backups.create({
        format: "plain",
        label: "pre-release",
      });
      assert.equal(created.namespace, "acme-prod");
      assert.equal(created.format, "plain");
      assert.equal(created.status, "pending");

      const ranJobs = platform.getRanJobs();
      assert.equal(ranJobs.length, 1);
      const jobSpec = ranJobs[0];
      assert.ok(jobSpec);
      assert.equal(jobSpec.image, "postgres:16-alpine");
      assert.equal(jobSpec.command?.[0], "sh");
      assert.equal(jobSpec.command?.[1], "-c");
      assert.ok(jobSpec.command?.[2]?.includes("pg_dump -Fp"));
      assert.deepEqual(jobSpec.env, {
        PGHOST: "orders-db.acme-prod.svc",
        PGPORT: "5432",
        PGDATABASE: "orders",
        PGUSER: "postgres",
      });
      assert.deepEqual(jobSpec.secretEnv, {
        PGPASSWORD: "password",
      });
      assert.deepEqual(jobSpec.labels, {
        format: "plain",
        label: "pre-release",
      });

      const after = await server.caller.backups.list();
      assert.equal(after.backups.length, 2);
      assert.equal(after.backups[0]?.jobName, created.jobName);
      assert.equal(after.backups[0]?.format, "plain");
      assert.equal(after.backups[1]?.jobName, "orders-db-backup-existing");
    } finally {
      await server.close();
    }
  });

  it("validates action inputs and maps HTTP status errors via PluginError.fromError", async () => {
    const caller = createTestCaller(plugin, createTestContextOverrides());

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

    await assert.rejects(
      () => caller.sql.query({ sql: "" }),
      (err: unknown) => err instanceof ActionValidationError,
    );

    await assert.rejects(
      () => caller.tables.browse({ table: "orders", limit: 0 }),
      (err: unknown) => err instanceof ActionValidationError,
    );

    const statusMappings: readonly (readonly [number, PluginErrorCode])[] = [
      [400, "BAD_REQUEST"],
      [401, "UNAUTHORIZED"],
      [403, "FORBIDDEN"],
      [404, "NOT_FOUND"],
      [409, "CONFLICT"],
      [503, "UNAVAILABLE"],
    ];

    for (const [httpStatus, expectedCode] of statusMappings) {
      const mapped = PluginError.fromError({
        status: httpStatus,
        message: `platform error ${httpStatus}`,
      });
      assert.equal(mapped.code, expectedCode);
      assert.ok(mapped.message.includes(`platform error ${httpStatus}`));
    }
  });
});
