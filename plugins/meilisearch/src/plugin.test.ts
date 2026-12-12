import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActionValidationError, PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import { plugin } from "./plugin.ts";

describe("@moonrake/plugin-meilisearch", () => {
  const t = testPlugin(plugin);

  it("validates manifest, templates, outputs, and panels", () => {
    const manifest = t.validate();
    assert.equal(manifest.name, "meilisearch");
    assert.equal(manifest.capabilities, undefined);
    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["playground"],
    );
  });

  it("renders workload image, env, volumes, and outputs from settings", () => {
    const prod = t.component("meilisearch");
    assert.equal(prod.workload.image, "getmeili/meilisearch:v1.13");
    assert.equal(prod.workload.env["MEILI_ENV"], "production");
    assert.equal(prod.workload.env["MEILI_MAX_INDEXING_MEMORY"], "1024Mb");
    assert.equal(prod.workload.env["MEILI_NO_ANALYTICS"], "true");
    assert.equal(prod.workload.volumes[0]?.size, "10Gi");
    assert.equal(prod.secrets["masterKey"]?.length, 32);
    assert.equal(
      prod.workload.env["MEILI_MASTER_KEY"],
      prod.secrets["masterKey"],
    );
    assert.equal(prod.outputs.MEILI_MASTER_KEY, prod.secrets["masterKey"]);
    assert.equal(
      prod.outputs.MEILI_URL,
      `http://${prod.outputs.MEILI_HOST}:7700`,
    );

    const dev = t.component("meilisearch", {
      version: "1.12",
      env: "development",
      storageSize: "25Gi",
      maxIndexingMemoryMb: 2048,
      noAnalytics: false,
    });
    assert.equal(dev.workload.image, "getmeili/meilisearch:v1.12");
    assert.equal(dev.workload.env["MEILI_ENV"], "development");
    assert.equal(dev.workload.env["MEILI_MAX_INDEXING_MEMORY"], "2048Mb");
    assert.equal(dev.workload.env["MEILI_NO_ANALYTICS"], "false");
    assert.equal(dev.workload.volumes[0]?.size, "25Gi");
  });

  it("enforces role-based panel visibility and RBAC action permissions", async () => {
    const instance = t.component("meilisearch");

    const viewer = instance.with({ role: "viewer" });
    assert.deepEqual(viewer.visiblePanels(), ["playground"]);
    await assert.rejects(
      () => viewer.actions.indexes.create({ uid: "books" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        viewer.actions.documents.add({
          indexUid: "books",
          documents: [{ id: "1" }],
        }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const none = instance.with({ role: "none" });
    assert.deepEqual(none.visiblePanels(), []);
    await assert.rejects(
      () => none.actions.indexes.list(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    assert.deepEqual(
      instance.with({ allow: ["indexes.list"] }).visiblePanels(),
      ["playground"],
    );
    assert.deepEqual(
      instance.with({ allow: ["documents.search"] }).visiblePanels(),
      [],
    );
  });

  it("validates action inputs and rejects missing required outputs", async () => {
    const instance = t.component("meilisearch");

    await assert.rejects(
      () => instance.actions.indexes.create({ uid: "bad uid with spaces!" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () =>
        instance.actions.documents.add({ indexUid: "books", documents: [] }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    const missingOutputs = instance.with({
      outputs: { MEILI_URL: "", MEILI_MASTER_KEY: "" },
    });
    await assert.rejects(
      () => missingOutputs.actions.indexes.list(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
  });
});
