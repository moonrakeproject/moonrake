import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

interface WaitForTaskArgs {
  readonly url: string;
  readonly masterKey: string;
  readonly taskUid: number;
  readonly timeoutMs?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function waitForMeiliTask(args: WaitForTaskArgs): Promise<void> {
  const deadline = Date.now() + (args.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    const res = await fetch(`${args.url}/tasks/${args.taskUid}`, {
      headers: {
        Authorization: `Bearer ${args.masterKey}`,
        Accept: "application/json",
      },
    });
    assert.equal(
      res.status,
      200,
      `Expected HTTP 200 polling Meilisearch task ${args.taskUid}, got ${res.status}`,
    );
    const body: unknown = await res.json();
    assert.ok(isPlainRecord(body), "Task response must be a JSON object");

    const status = body["status"];
    if (status === "succeeded") {
      return;
    }
    if (status === "failed" || status === "canceled") {
      throw new Error(
        `Meilisearch task ${args.taskUid} ended with status "${String(status)}": ${JSON.stringify(body["error"])}`,
      );
    }

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  throw new Error(`Timed out waiting for Meilisearch task ${args.taskUid}`);
}

describe("@moonrake/plugins (meilisearch) integration", () => {
  const t = testPlugin(plugin);

  it("runs index/document CRUD, search, settings, and auth errors against live Meilisearch", async () => {
    await using instance = await t
      .component("meilisearch", { env: "development" })
      .start();

    const indexUid = "books";
    const meiliUrl = instance.outputs.MEILI_URL;
    const masterKey = instance.outputs.MEILI_MASTER_KEY;

    // 1. meilisearch.indexes.create -> meilisearch.indexes.list
    const createTask = await instance.actions.meilisearch.indexes.create({
      uid: indexUid,
      primaryKey: "id",
    });
    assert.equal(createTask.indexUid, indexUid);
    assert.equal(createTask.type, "indexCreation");
    await waitForMeiliTask({
      url: meiliUrl,
      masterKey,
      taskUid: createTask.taskUid,
    });

    const listed = await instance.actions.meilisearch.indexes.list();
    assert.equal(listed.total, 1);
    const createdIndex = listed.results.find((idx) => idx.uid === indexUid);
    assert.ok(createdIndex !== undefined, "Created index must appear in list");
    assert.equal(createdIndex.primaryKey, "id");

    // 2. meilisearch.documents.add -> meilisearch.documents.search
    const addTask = await instance.actions.meilisearch.documents.add({
      indexUid,
      documents: [
        {
          id: "book-1",
          title: "Dune",
          author: "Frank Herbert",
          genre: "Science Fiction",
        },
        {
          id: "book-2",
          title: "Neuromancer",
          author: "William Gibson",
          genre: "Cyberpunk",
        },
        {
          id: "book-3",
          title: "Designing Data-Intensive Applications",
          author: "Martin Kleppmann",
          genre: "Engineering",
        },
      ],
    });
    assert.equal(addTask.indexUid, indexUid);
    await waitForMeiliTask({
      url: meiliUrl,
      masterKey,
      taskUid: addTask.taskUid,
    });

    const searchRes = await instance.actions.meilisearch.documents.search({
      indexUid,
      query: "Neuromancer",
      limit: 10,
    });
    assert.equal(searchRes.estimatedTotalHits, 1);
    assert.equal(searchRes.hits.length, 1);
    assert.equal(searchRes.hits[0]?.["id"], "book-2");
    assert.equal(searchRes.hits[0]?.["author"], "William Gibson");

    // 3. meilisearch.indexes.settings
    const settingsRes = await instance.actions.meilisearch.indexes.settings({
      indexUid,
    });
    assert.equal(settingsRes.indexUid, indexUid);
    assert.ok(
      Array.isArray(settingsRes.settings["searchableAttributes"]),
      "Settings must include searchableAttributes array",
    );
    assert.ok(
      Array.isArray(settingsRes.settings["rankingRules"]),
      "Settings must include rankingRules array",
    );

    // 4. meilisearch.documents.del -> verify removal
    const deleteTask = await instance.actions.meilisearch.documents.del({
      indexUid,
      documentId: "book-2",
    });
    assert.equal(deleteTask.indexUid, indexUid);
    await waitForMeiliTask({
      url: meiliUrl,
      masterKey,
      taskUid: deleteTask.taskUid,
    });

    const afterDelete = await instance.actions.meilisearch.documents.search({
      indexUid,
      query: "Neuromancer",
      limit: 10,
    });
    assert.equal(afterDelete.estimatedTotalHits, 0);
    assert.equal(afterDelete.hits.length, 0);

    const remaining = await instance.actions.meilisearch.documents.search({
      indexUid,
      query: "",
      limit: 10,
    });
    assert.equal(remaining.estimatedTotalHits, 2);

    // 5. Invalid master key maps to PluginError(FORBIDDEN | UNAUTHORIZED)
    const badAuth = instance.with({
      outputs: { MEILI_MASTER_KEY: "wrong-master-key" },
    });
    await assert.rejects(
      () => badAuth.actions.meilisearch.indexes.list(),
      (err: unknown) =>
        err instanceof PluginError &&
        (err.code === "FORBIDDEN" || err.code === "UNAUTHORIZED"),
    );
  });
});
