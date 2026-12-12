import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ActionValidationError,
  createCanProxy,
  PluginError,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import { createTestCaller } from "@moonrake/plugin/test";
import panels from "./panels.ts";
import { plugin } from "./plugin.ts";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        out[key] = canonicalize(entry);
      }
    }
    return out;
  }
  return value;
}

describe("keycloak plugin", () => {
  it("compiles databaseUrl with varRef/writeOnly metadata, nested actions, lazy panel, and matching snapshot", () => {
    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
      uiEntry: "entry.js",
      pluginApiVersion: "0.1.0",
    });

    assert.equal(manifest.name, "keycloak");
    assert.equal(manifest.uiEntry, "entry.js");
    assert.equal(
      manifest.backend?.image,
      "ghcr.io/moonrakeproject/plugin-keycloak-backend:0.1.0",
    );
    assert.equal(manifest.componentTypes.length, 1);
    assert.equal(manifest.componentTypes[0]?.id, "keycloak");
    assert.equal(manifest.componentTypes[0]?.schemaVersion, 1);
    assert.equal(manifest.componentTypes[0]?.workload.kind, "stateless");
    assert.equal(
      manifest.componentTypes[0]?.workload.image,
      "quay.io/keycloak/keycloak:{{ .settings.version }}",
    );
    assert.equal(manifest.capabilities, undefined);

    const versionProp =
      manifest.componentTypes[0]?.settingsSchema.properties["version"];
    assert.deepEqual(versionProp?.enum, ["26.0", "26.1"]);

    const dbProp =
      manifest.componentTypes[0]?.settingsSchema.properties["databaseUrl"];
    assert.ok(dbProp !== undefined);
    assert.equal(dbProp.writeOnly, true);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Moonrake varRef syntax
    assert.deepEqual(dbProp.examples, ["${{ postgres.DATABASE_URL }}"]);
    assert.equal(dbProp["x-moonrake"]?.varRef, true);

    const outputNames = manifest.componentTypes[0]?.outputs.map((o) => o.name);
    assert.deepEqual(outputNames, [
      "KEYCLOAK_INTERNAL_URL",
      "KEYCLOAK_URL",
      "KEYCLOAK_ADMIN_USER",
      "KEYCLOAK_ADMIN_PASSWORD",
    ]);

    const sensitiveOutputs = manifest.componentTypes[0]?.outputs
      .filter((o) => o.sensitive)
      .map((o) => o.name);
    assert.deepEqual(sensitiveOutputs, ["KEYCLOAK_ADMIN_PASSWORD"]);

    assert.deepEqual(
      manifest.actions.map((a) => ({
        id: a.id,
        role: a.role,
        mutating: a.mutating,
      })),
      [
        { id: "realms-list", role: "viewer", mutating: false },
        { id: "realms-create", role: "editor", mutating: true },
        { id: "users-list", role: "viewer", mutating: false },
        { id: "users-create", role: "editor", mutating: true },
        { id: "users-del", role: "editor", mutating: true },
        { id: "clients-list", role: "viewer", mutating: false },
        { id: "clients-create", role: "editor", mutating: true },
        { id: "clients-del", role: "editor", mutating: true },
      ],
    );

    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["admin"],
    );

    const defaultVersion: "26.1" = "26.1";
    const defaultProxyHeaders: "xforwarded" = "xforwarded";
    const baseSettings = {
      databaseUrl: "",
      version: defaultVersion,
      adminUser: "admin",
      hostname: "",
      proxyHeaders: defaultProxyHeaders,
      replicas: 1,
      cpu: "500m",
      memory: "1Gi",
    };
    const panelComponent = {
      name: "sso",
      type: "keycloak",
      project: "demo",
      environment: "prod",
    };
    assert.equal(
      panels[0]?.visible?.({
        can: createCanProxy<typeof plugin.actions>(new Set(["realms-list"])),
        settings: baseSettings,
        component: panelComponent,
      }),
      true,
    );
    assert.equal(
      panels[0]?.visible?.({
        can: createCanProxy<typeof plugin.actions>(new Set()),
        settings: baseSettings,
        component: panelComponent,
      }),
      false,
    );

    const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));
    const snapshotPath = join(
      pluginDir,
      "migrations",
      "meta",
      "keycloak_v1.snapshot.json",
    );
    const snapshotRaw: unknown = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.ok(isPlainRecord(snapshotRaw));
    assert.deepEqual(
      canonicalize(snapshotRaw),
      canonicalize(manifest.componentTypes[0]?.settingsSchema),
    );
  });

  it("rejects actions with PRECONDITION_FAILED when required outputs are missing", async () => {
    const emptyCaller = createTestCaller(plugin, {
      component: "sso",
      componentType: "keycloak",
      outputs: {},
    });

    await assert.rejects(
      () => emptyCaller.realms.list(),
      (err: unknown) => {
        assert.ok(err instanceof PluginError);
        assert.equal(err.code, "PRECONDITION_FAILED");
        return true;
      },
    );

    const missingCredsCaller = createTestCaller(plugin, {
      component: "sso",
      componentType: "keycloak",
      outputs: {
        KEYCLOAK_INTERNAL_URL: "http://sso.demo-prod.svc:8080",
      },
    });

    await assert.rejects(
      () => missingCredsCaller.users.list({ realm: "master" }),
      (err: unknown) => {
        assert.ok(err instanceof PluginError);
        assert.equal(err.code, "PRECONDITION_FAILED");
        return true;
      },
    );
  });

  it("validates action inputs with Zod before connecting to Keycloak", async () => {
    const caller = createTestCaller(plugin, {
      component: "sso",
      componentType: "keycloak",
      outputs: {},
    });

    await assert.rejects(
      () => caller.realms.create({ realm: "bad realm!" }),
      (err: unknown) => {
        assert.ok(err instanceof ActionValidationError);
        assert.equal(err.phase, "input");
        return true;
      },
    );

    await assert.rejects(
      () => caller.users.list({ realm: "master", max: 1000 }),
      (err: unknown) => {
        assert.ok(err instanceof ActionValidationError);
        assert.equal(err.phase, "input");
        return true;
      },
    );

    await assert.rejects(
      () => caller.users.create({ realm: "master", username: "" }),
      (err: unknown) => {
        assert.ok(err instanceof ActionValidationError);
        assert.equal(err.phase, "input");
        return true;
      },
    );

    await assert.rejects(
      () => caller.clients.del({ realm: "master", id: "" }),
      (err: unknown) => {
        assert.ok(err instanceof ActionValidationError);
        assert.equal(err.phase, "input");
        return true;
      },
    );
  });
});
