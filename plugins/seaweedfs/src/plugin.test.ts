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

describe("@moonrake/plugin-seaweedfs", () => {
  it("serializes a valid manifest, workload spec, schema snapshot, and zero capabilities", () => {
    assert.deepEqual(plugin.capabilities, []);

    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
      uiEntry: "entry.js",
    });
    assert.equal(manifest.name, "seaweedfs");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(
      manifest.backend?.image,
      "ghcr.io/moonrakeproject/plugin-seaweedfs-backend:0.1.0",
    );
    assert.equal(manifest.capabilities, undefined);
    assert.equal(manifest.componentTypes.length, 1);

    const st = manifest.componentTypes[0];
    assert.ok(st);
    assert.equal(st.id, "seaweedfs");
    assert.equal(st.icon, "hard-drive");
    assert.equal(st.schemaVersion, 1);
    assert.equal(st.workload.kind, "stateful");
    assert.equal(
      st.workload.image,
      "chrislusf/seaweedfs:{{ .settings.version }}",
    );
    assert.deepEqual(st.workload.ports, [
      { name: "s3", port: "{{ .settings.s3Port }}" },
      { name: "master", port: 9333 },
      { name: "filer", port: 8888 },
    ]);
    assert.deepEqual(st.workload.secrets, {
      accessKeyId: { generate: "alphanumeric", length: 20 },
      secretAccessKey: { generate: "alphanumeric", length: 40 },
    });
    assert.equal(st.workload.files?.length, 1);
    assert.equal(st.workload.files?.[0]?.path, "/etc/seaweedfs/s3.json");
    assert.equal(st.workload.files?.[0]?.secret, true);
    assert.deepEqual(st.workload.args, [
      "server",
      "-dir=/data",
      "-s3",
      "-s3.port={{ .settings.s3Port }}",
      "-s3.config=/etc/seaweedfs/s3.json",
      "-volume.max=0",
      "-master.volumeSizeLimitMB={{ .settings.volumeSizeLimitMb }}",
    ]);
    assert.deepEqual(st.workload.volumes, [
      {
        name: "data",
        mountPath: "/data",
        size: "{{ .settings.storageSize }}",
      },
    ]);
    assert.deepEqual(st.workload.route, {
      when: '(.publicDomain // "") != ""',
      host: "{{ .settings.publicDomain }}",
      port: "s3",
    });
    assert.deepEqual(st.workload.probes?.readiness, {
      tcpSocket: { port: "s3" },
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
          name: "S3_ENDPOINT",
          value: "http://{{ .service.host }}:{{ .service.port.s3 }}",
          sensitive: false,
        },
        {
          name: "S3_REGION",
          value: "{{ .settings.region }}",
          sensitive: false,
        },
        {
          name: "S3_PUBLIC_URL",
          value: "{{ .route.url | default .outputs.S3_ENDPOINT }}",
          sensitive: false,
        },
        {
          name: "S3_ACCESS_KEY_ID",
          value: "{{ .secrets.accessKeyId }}",
          sensitive: true,
        },
        {
          name: "S3_SECRET_ACCESS_KEY",
          value: "{{ .secrets.secretAccessKey }}",
          sensitive: true,
        },
      ],
    );

    assert.deepEqual(
      manifest.actions.map((a) => ({
        id: a.id,
        role: a.role,
        mutating: a.mutating,
        streaming: a.streaming,
      })),
      [
        {
          id: "buckets-list",
          role: "viewer",
          mutating: false,
          streaming: false,
        },
        {
          id: "buckets-create",
          role: "editor",
          mutating: true,
          streaming: false,
        },
        {
          id: "buckets-del",
          role: "editor",
          mutating: true,
          streaming: false,
        },
        {
          id: "objects-list",
          role: "viewer",
          mutating: false,
          streaming: false,
        },
        {
          id: "objects-upload",
          role: "editor",
          mutating: true,
          streaming: false,
        },
        {
          id: "objects-download",
          role: "viewer",
          mutating: false,
          streaming: true,
        },
        {
          id: "objects-del",
          role: "editor",
          mutating: true,
          streaming: false,
        },
      ],
    );

    assert.equal(manifest.panels.length, 1);
    assert.equal(manifest.panels[0]?.id, "buckets");
    assert.deepEqual(manifest.panels[0]?.componentTypes, ["seaweedfs"]);

    const here = dirname(fileURLToPath(import.meta.url));
    const journalPath = join(here, "..", "migrations", "meta", "_journal.json");
    const snapshotPath = join(
      here,
      "..",
      "migrations",
      "meta",
      "seaweedfs_v1.snapshot.json",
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
    const bucketsPanel = panels[0];
    assert.ok(bucketsPanel?.visible);

    const panelComponent = {
      name: "storage",
      type: "seaweedfs",
      project: "demo",
      environment: "prod",
    };
    const panelSettings = {
      version: "3.85",
      storageSize: "20Gi",
      region: "us-east-1",
      s3Port: 8333,
      publicDomain: "",
      volumeSizeLimitMb: 1024,
    };

    assert.equal(
      bucketsPanel.visible({
        can: createCanProxy<typeof plugin.actions>(new Set(["buckets-list"])),
        settings: panelSettings,
        component: panelComponent,
      }),
      true,
    );
    assert.equal(
      bucketsPanel.visible({
        can: createCanProxy<typeof plugin.actions>(new Set()),
        settings: panelSettings,
        component: panelComponent,
      }),
      false,
    );
  });

  it("throws PRECONDITION_FAILED when required outputs are missing", async () => {
    const caller = createTestCaller(plugin, {
      component: "storage",
      componentType: "seaweedfs",
      outputs: {},
    });

    await assert.rejects(
      () => caller.buckets.list(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
  });

  it("validates action inputs with Zod schemas", async () => {
    const caller = createTestCaller(plugin, {
      component: "storage",
      componentType: "seaweedfs",
      outputs: {
        S3_ENDPOINT: "http://127.0.0.1:8333",
        S3_REGION: "us-east-1",
        S3_PUBLIC_URL: "http://127.0.0.1:8333",
        S3_ACCESS_KEY_ID: "TESTKEY",
        S3_SECRET_ACCESS_KEY: "TESTSECRET",
      },
    });

    await assert.rejects(
      () => caller.buckets.create({ bucket: "INVALID_BUCKET!" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () =>
        caller.objects.upload({
          bucket: "valid-bucket",
          key: "",
          content: "hello",
        }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );
  });
});
