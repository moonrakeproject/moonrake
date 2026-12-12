import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApiException } from "@kubernetes/client-node";
import {
  ActionValidationError,
  createCanProxy,
  PluginError,
  type PluginErrorCode,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import {
  createTestCaller,
  type TestActionContextOverrides,
} from "@moonrake/plugin/test";
import { backupJob } from "./backup_job.ts";
import { postgres, postgresSettings } from "./component.ts";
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
  it("serializes a valid manifest with compiled settings schema and declared batch/jobs RBAC permissions", () => {
    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
    });

    assert.equal(manifest.name, "postgres");
    assert.equal(manifest.version, "0.1.0");
    assert.deepEqual(manifest.backend, {
      image: "ghcr.io/moonrakeproject/plugin-postgres-backend:0.1.0",
      port: 8080,
      healthPath: "/healthz",
    });
    assert.equal(manifest.componentTypes.length, 1);

    const ct = manifest.componentTypes[0];
    assert.ok(ct);
    assert.equal(ct.id, "postgres");
    assert.equal(ct.icon, "database");
    assert.equal(ct.schemaVersion, 1);
    assert.equal(ct.chart, "charts/postgres");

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

  it("builds valid Kubernetes pg_dump Job names and manifests", () => {
    const now = new Date("2026-04-01T12:00:00Z");
    const jobName = backupJob.buildName({
      component: "orders-db",
      now,
      label: "Pre Release!",
    });
    assert.equal(jobName, "orders-db-backup-pre-release-20260401120000");

    const longName = backupJob.buildName({
      component: "a".repeat(80),
      now,
      label: "nightly-full-backup",
    });
    assert.ok(longName.length <= 63);
    assert.match(longName, /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);

    const manifest = backupJob.buildManifest({
      jobName,
      namespace: "acme-prod",
      component: "orders-db",
      serviceHost: "orders-db.acme-prod.svc",
      pgVersion: "16",
      format: "plain",
    });

    assert.equal(manifest.apiVersion, "batch/v1");
    assert.equal(manifest.kind, "Job");
    assert.equal(manifest.metadata?.name, jobName);
    assert.equal(manifest.metadata?.namespace, "acme-prod");
    assert.equal(
      manifest.metadata?.labels?.["moonrake.io/backup-format"],
      "plain",
    );

    const container = manifest.spec?.template.spec?.containers?.[0];
    assert.ok(container);
    assert.equal(container.image, "postgres:16-alpine");
    assert.ok(container.command?.[2]?.includes("pg_dump -Fp"));
    assert.ok(container.command?.[2]?.includes(`/tmp/${jobName}.sql`));
    assert.equal(
      container.env?.find((e) => e.name === "PGPASSWORD")?.valueFrom
        ?.secretKeyRef?.name,
      "orders-db-credentials",
    );
  });

  it("validates action inputs and maps Kubernetes ApiException via PluginError.fromError", async () => {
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
      const apiErr = new ApiException(
        httpStatus,
        `HTTP ${httpStatus}`,
        JSON.stringify({ message: `k8s error ${httpStatus}` }),
        {},
      );
      const mapped = PluginError.fromError(apiErr);
      assert.equal(mapped.code, expectedCode);
      assert.ok(mapped.message.includes(`k8s error ${httpStatus}`));
    }
  });
});
