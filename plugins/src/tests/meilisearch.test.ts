import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActionValidationError, PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

describe("@moonrake/plugins (meilisearch)", () => {
  const t = testPlugin(plugin);

  it("exposes meilisearch panels and actions in the unified manifest", () => {
    const manifest = t.validate();
    assert.equal(manifest.name, "moonrake");
    assert.deepEqual(
      manifest.panels
        .filter((p) => p.componentTypes.includes("meilisearch"))
        .map((p) => p.id),
      ["playground"],
    );
    assert.deepEqual(
      manifest.actions
        .filter((a) => a.id.startsWith("meilisearch-"))
        .map((a) => a.id),
      [
        "meilisearch-indexes-list",
        "meilisearch-indexes-create",
        "meilisearch-indexes-settings",
        "meilisearch-documents-search",
        "meilisearch-documents-add",
        "meilisearch-documents-del",
      ],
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
      () => viewer.actions.meilisearch.indexes.create({ uid: "books" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        viewer.actions.meilisearch.documents.add({
          indexUid: "books",
          documents: [{ id: "1" }],
        }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const none = instance.with({ role: "none" });
    assert.deepEqual(none.visiblePanels(), []);
    await assert.rejects(
      () => none.actions.meilisearch.indexes.list(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    assert.deepEqual(
      instance.with({ allow: ["meilisearch.indexes.list"] }).visiblePanels(),
      ["playground"],
    );
    assert.deepEqual(
      instance
        .with({ allow: ["meilisearch.documents.search"] })
        .visiblePanels(),
      [],
    );
  });

  it("validates action inputs and rejects missing required outputs", async () => {
    const instance = t.component("meilisearch");

    await assert.rejects(
      () =>
        instance.actions.meilisearch.indexes.create({
          uid: "bad uid with spaces!",
        }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () =>
        instance.actions.meilisearch.documents.add({
          indexUid: "books",
          documents: [],
        }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    const missingOutputs = instance.with({
      outputs: { MEILI_URL: "", MEILI_MASTER_KEY: "" },
    });
    await assert.rejects(
      () => missingOutputs.actions.meilisearch.indexes.list(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
  });
});
