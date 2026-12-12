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

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        out[key] = canonicalizeJson(entry);
      }
    }
    return out;
  }
  return value;
}

describe("@moonrake/plugin-meilisearch", () => {
  it("serializes a valid manifest, workload spec, schema snapshot, and zero capabilities", () => {
    assert.deepEqual(plugin.capabilities, []);

    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
      uiEntry: "entry.js",
    });
    assert.equal(manifest.name, "meilisearch");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(
      manifest.backend?.image,
      "ghcr.io/moonrakeproject/plugin-meilisearch-backend:0.1.0",
    );
    assert.equal(manifest.capabilities, undefined);
    assert.equal(manifest.componentTypes.length, 1);

    const st = manifest.componentTypes[0];
    assert.ok(st);
    assert.equal(st.id, "meilisearch");
    assert.equal(st.icon, "search");
    assert.equal(st.schemaVersion, 1);
    assert.equal(st.workload.kind, "stateful");
    assert.equal(
      st.workload.image,
      "getmeili/meilisearch:v{{ .settings.version }}",
    );
    assert.deepEqual(st.workload.ports, [{ name: "http", port: 7700 }]);
    assert.deepEqual(st.workload.secrets, {
      masterKey: { generate: "alphanumeric", length: 32 },
    });
    assert.deepEqual(st.workload.env, {
      MEILI_HTTP_ADDR: "0.0.0.0:7700",
      MEILI_DB_PATH: "/meili_data/data.ms",
      MEILI_ENV: "{{ .settings.env }}",
      MEILI_MASTER_KEY: "{{ .secrets.masterKey }}",
      MEILI_MAX_INDEXING_MEMORY: "{{ .settings.maxIndexingMemoryMb }}Mb",
      MEILI_NO_ANALYTICS: "{{ .settings.noAnalytics }}",
    });
    assert.deepEqual(st.workload.volumes, [
      {
        name: "data",
        mountPath: "/meili_data",
        size: "{{ .settings.storageSize }}",
      },
    ]);
    assert.deepEqual(st.workload.probes?.readiness, {
      httpGet: { path: "/health", port: "http" },
      initialDelaySeconds: 5,
      periodSeconds: 10,
    });
    assert.deepEqual(
      st.outputs.map((o) => ({
        name: o.name,
        value: o.value,
        sensitive: Boolean(o.sensitive),
      })),
      [
        {
          name: "MEILI_HOST",
          value: "{{ .service.host }}",
          sensitive: false,
        },
        {
          name: "MEILI_URL",
          value: "http://{{ .service.host }}:{{ .service.port.http }}",
          sensitive: false,
        },
        {
          name: "MEILI_MASTER_KEY",
          value: "{{ .secrets.masterKey }}",
          sensitive: true,
        },
      ],
    );

    assert.deepEqual(
      manifest.actions.map((a) => ({
        id: a.id,
        role: a.role,
        mutating: a.mutating,
      })),
      [
        { id: "indexes-list", role: "viewer", mutating: false },
        { id: "indexes-create", role: "editor", mutating: true },
        { id: "indexes-settings", role: "viewer", mutating: false },
        { id: "documents-search", role: "viewer", mutating: false },
        { id: "documents-add", role: "editor", mutating: true },
        { id: "documents-del", role: "editor", mutating: true },
      ],
    );

    assert.equal(manifest.panels.length, 1);
    assert.equal(manifest.panels[0]?.id, "playground");
    assert.deepEqual(manifest.panels[0]?.componentTypes, ["meilisearch"]);

    const here = dirname(fileURLToPath(import.meta.url));
    const journalPath = join(here, "..", "migrations", "meta", "_journal.json");
    const snapshotPath = join(
      here,
      "..",
      "migrations",
      "meta",
      "meilisearch_v1.snapshot.json",
    );
    const journalRaw: unknown = JSON.parse(readFileSync(journalPath, "utf8"));
    assert.ok(isPlainRecord(journalRaw));
    assert.ok(Array.isArray(journalRaw["entries"]));
    assert.equal(journalRaw["entries"].length, 1);

    const snapshotRaw: unknown = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.deepEqual(
      canonicalizeJson(snapshotRaw),
      canonicalizeJson(st.settingsSchema),
    );
  });

  it("evaluates panel visibility via definePanels and createCanProxy", () => {
    const playgroundPanel = panels[0];
    assert.ok(playgroundPanel?.visible);

    const panelComponent = {
      name: "search",
      type: "meilisearch",
      project: "demo",
      environment: "prod",
    };
    const panelSettings: {
      readonly version: string;
      readonly env: "production" | "development";
      readonly storageSize: string;
      readonly maxIndexingMemoryMb: number;
      readonly noAnalytics: boolean;
    } = {
      version: "1.13",
      env: "production",
      storageSize: "10Gi",
      maxIndexingMemoryMb: 1024,
      noAnalytics: true,
    };

    assert.equal(
      playgroundPanel.visible({
        can: createCanProxy<typeof plugin.actions>(new Set(["indexes-list"])),
        settings: panelSettings,
        component: panelComponent,
      }),
      true,
    );
    assert.equal(
      playgroundPanel.visible({
        can: createCanProxy<typeof plugin.actions>(new Set()),
        settings: panelSettings,
        component: panelComponent,
      }),
      false,
    );
  });

  it("throws PRECONDITION_FAILED when required outputs are missing", async () => {
    const caller = createTestCaller(plugin, {
      component: "search",
      componentType: "meilisearch",
      outputs: {},
    });

    await assert.rejects(
      () => caller.indexes.list(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
  });

  it("validates action inputs with Zod schemas", async () => {
    const caller = createTestCaller(plugin, {
      component: "search",
      componentType: "meilisearch",
      outputs: {
        MEILI_URL: "http://127.0.0.1:7700",
        MEILI_MASTER_KEY: "test-key",
      },
    });

    await assert.rejects(
      () => caller.indexes.create({ uid: "bad uid with spaces!" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => caller.documents.add({ indexUid: "books", documents: [] }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );
  });
});
