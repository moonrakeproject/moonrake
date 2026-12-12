import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PluginError } from "@moonrake/plugin";
import {
  createTestCaller,
  createTestServer,
  type TestServer,
} from "@moonrake/plugin/test";
import {
  GenericContainer,
  type StartedTestContainer,
  Wait,
} from "testcontainers";
import { plugin } from "./plugin.ts";

const MEILI_IMAGE = "getmeili/meilisearch:v1.12";
const MEILI_PORT = 7700;
const MASTER_KEY = "meili-integration-master-key-1234567890";

interface WaitForTaskArgs {
  readonly url: string;
  readonly masterKey: string;
  readonly taskUid: number;
  readonly timeoutMs?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isConnectError(
  err: unknown,
): err is Error & { readonly code: number; readonly rawMessage: string } {
  return (
    err instanceof Error &&
    err.name === "ConnectError" &&
    "code" in err &&
    typeof err.code === "number" &&
    "rawMessage" in err &&
    typeof err.rawMessage === "string"
  );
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

describe("@moonrake/plugin-meilisearch integration (Testcontainers)", () => {
  let container: StartedTestContainer | undefined;
  let testServer: TestServer<typeof plugin> | undefined;
  let meiliUrl = "";

  before(async () => {
    container = await new GenericContainer(MEILI_IMAGE)
      .withEnvironment({
        MEILI_MASTER_KEY: MASTER_KEY,
        MEILI_ENV: "development",
        MEILI_NO_ANALYTICS: "true",
      })
      .withExposedPorts(MEILI_PORT)
      .withWaitStrategy(Wait.forHttp("/health", MEILI_PORT).forStatusCode(200))
      .start();

    meiliUrl = `http://${container.getHost()}:${container.getMappedPort(MEILI_PORT)}`;

    testServer = await createTestServer(plugin, {
      token: "meili-integration-rpc-token",
      context: {
        project: "integration",
        environment: "test",
        namespace: "integration-test",
        component: "search",
        componentType: "meilisearch",
        actor: { user: "ci", groups: ["editors"] },
        outputs: {
          MEILI_URL: meiliUrl,
          MEILI_MASTER_KEY: MASTER_KEY,
        },
      },
    });
  });

  after(async () => {
    if (testServer !== undefined) {
      await testServer.close();
    }
    if (container !== undefined) {
      await container.stop();
    }
  });

  it("creates an index, indexes documents, searches, reads settings, and deletes a document over ConnectRPC", async () => {
    assert.ok(testServer !== undefined);
    const indexUid = "books";

    // 1. indexes.create
    const createTask = await testServer.caller.indexes.create({
      uid: indexUid,
      primaryKey: "id",
    });
    assert.equal(createTask.indexUid, indexUid);
    assert.equal(createTask.type, "indexCreation");
    await waitForMeiliTask({
      url: meiliUrl,
      masterKey: MASTER_KEY,
      taskUid: createTask.taskUid,
    });

    // 2. indexes.list
    const listed = await testServer.caller.indexes.list();
    assert.equal(listed.total, 1);
    const createdIndex = listed.results.find((idx) => idx.uid === indexUid);
    assert.ok(createdIndex !== undefined, "Created index must appear in list");
    assert.equal(createdIndex.primaryKey, "id");

    // 3. documents.add -> wait -> documents.search
    const addTask = await testServer.caller.documents.add({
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
      masterKey: MASTER_KEY,
      taskUid: addTask.taskUid,
    });

    const searchRes = await testServer.caller.documents.search({
      indexUid,
      query: "Neuromancer",
      limit: 10,
    });
    assert.equal(searchRes.estimatedTotalHits, 1);
    assert.equal(searchRes.hits.length, 1);
    assert.equal(searchRes.hits[0]?.["id"], "book-2");
    assert.equal(searchRes.hits[0]?.["author"], "William Gibson");

    // 4. indexes.settings
    const settingsRes = await testServer.caller.indexes.settings({ indexUid });
    assert.equal(settingsRes.indexUid, indexUid);
    assert.ok(
      Array.isArray(settingsRes.settings["searchableAttributes"]),
      "Settings must include searchableAttributes array",
    );
    assert.ok(
      Array.isArray(settingsRes.settings["rankingRules"]),
      "Settings must include rankingRules array",
    );

    // 5. documents.del -> wait -> verify removal
    const deleteTask = await testServer.caller.documents.del({
      indexUid,
      documentId: "book-2",
    });
    assert.equal(deleteTask.indexUid, indexUid);
    await waitForMeiliTask({
      url: meiliUrl,
      masterKey: MASTER_KEY,
      taskUid: deleteTask.taskUid,
    });

    const afterDelete = await testServer.caller.documents.search({
      indexUid,
      query: "Neuromancer",
      limit: 10,
    });
    assert.equal(afterDelete.estimatedTotalHits, 0);
    assert.equal(afterDelete.hits.length, 0);

    const remaining = await testServer.caller.documents.search({
      indexUid,
      query: "",
      limit: 10,
    });
    assert.equal(remaining.estimatedTotalHits, 2);
  });

  it("maps invalid API key errors to PluginError and ConnectError", async () => {
    const badOutputs = {
      MEILI_URL: meiliUrl,
      MEILI_MASTER_KEY: "wrong-master-key",
    };

    // In-process caller maps to PluginError (FORBIDDEN or UNAUTHORIZED)
    const badCaller = createTestCaller(plugin, {
      component: "search",
      componentType: "meilisearch",
      outputs: badOutputs,
    });
    await assert.rejects(
      () => badCaller.indexes.list(),
      (err: unknown) =>
        err instanceof PluginError &&
        (err.code === "FORBIDDEN" || err.code === "UNAUTHORIZED"),
    );

    // ConnectRPC server maps to ConnectError (PermissionDenied=7 or Unauthenticated=16)
    const badServer = await createTestServer(plugin, {
      token: "meili-bad-auth-rpc-token",
      context: {
        component: "search",
        componentType: "meilisearch",
        outputs: badOutputs,
      },
    });
    try {
      await assert.rejects(
        () => badServer.caller.indexes.list(),
        (err: unknown) =>
          isConnectError(err) && (err.code === 7 || err.code === 16),
      );
    } finally {
      await badServer.close();
    }
  });
});
