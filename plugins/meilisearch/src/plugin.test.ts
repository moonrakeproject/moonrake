import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as http from "node:http";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createCanProxy,
  PluginError,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import { createTestCaller, createTestServer } from "@moonrake/plugin/test";
import { MeilisearchApiError } from "meilisearch";
import { meiliClient } from "./meili_client.ts";
import panels from "./panels.ts";
import { plugin } from "./plugin.ts";

interface MockIndexState {
  uid: string;
  primaryKey: string | null;
  createdAt: string;
  updatedAt: string;
  documents: Map<string, Record<string, unknown>>;
  settings: Record<string, unknown>;
}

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

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    if (Buffer.isBuffer(chunk)) {
      chunks.push(chunk);
    } else if (typeof chunk === "string") {
      chunks.push(Buffer.from(chunk, "utf8"));
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

function createMockMeiliServer(expectedKey: string) {
  let taskCounter = 0;
  const indexes = new Map<string, MockIndexState>();
  const now = "2026-01-01T00:00:00.000Z";

  const sendJson = (
    res: http.ServerResponse,
    status: number,
    payload: unknown,
  ): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const auth = req.headers["authorization"];
      if (auth !== `Bearer ${expectedKey}`) {
        sendJson(res, 401, {
          message: "The provided API key is invalid.",
          code: "invalid_api_key",
          type: "auth",
        });
        return;
      }

      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      const method = req.method ?? "GET";
      const bodyText = await readRequestBody(req);
      let body: unknown;
      if (bodyText.trim().length > 0) {
        body = JSON.parse(bodyText);
      }

      // GET /indexes
      if (method === "GET" && pathname === "/indexes") {
        const list = [...indexes.values()].map((idx) => ({
          uid: idx.uid,
          primaryKey: idx.primaryKey,
          createdAt: idx.createdAt,
          updatedAt: idx.updatedAt,
        }));
        const offset = Number(parsedUrl.searchParams.get("offset") ?? 0);
        const limit = Number(parsedUrl.searchParams.get("limit") ?? 20);
        sendJson(res, 200, {
          results: list.slice(offset, offset + limit),
          offset,
          limit,
          total: list.length,
        });
        return;
      }

      // POST /indexes
      if (method === "POST" && pathname === "/indexes") {
        if (!isPlainRecord(body) || typeof body["uid"] !== "string") {
          sendJson(res, 400, {
            message: "Missing uid",
            code: "missing_index_uid",
            type: "invalid_request",
          });
          return;
        }
        const uid = body["uid"];
        const pk =
          typeof body["primaryKey"] === "string" ? body["primaryKey"] : null;
        indexes.set(uid, {
          uid,
          primaryKey: pk,
          createdAt: now,
          updatedAt: now,
          documents: new Map(),
          settings: {
            searchableAttributes: ["*"],
            filterableAttributes: ["genre", "category"],
            sortableAttributes: ["year"],
          },
        });
        taskCounter += 1;
        sendJson(res, 202, {
          taskUid: taskCounter,
          indexUid: uid,
          status: "enqueued",
          type: "indexCreation",
          enqueuedAt: now,
        });
        return;
      }

      const match = /^\/indexes\/([^/]+)(\/.*)?$/.exec(pathname);
      if (!match?.[1]) {
        sendJson(res, 404, {
          message: "Route not found",
          code: "not_found",
          type: "invalid_request",
        });
        return;
      }

      const indexUid = decodeURIComponent(match[1]);
      const subPath = match[2] ?? "";
      const index = indexes.get(indexUid);

      if (!index) {
        sendJson(res, 404, {
          message: `Index \`${indexUid}\` not found.`,
          code: "index_not_found",
          type: "invalid_request",
        });
        return;
      }

      // DELETE /indexes/:uid
      if (method === "DELETE" && subPath === "") {
        indexes.delete(indexUid);
        taskCounter += 1;
        sendJson(res, 202, {
          taskUid: taskCounter,
          indexUid,
          status: "enqueued",
          type: "indexDeletion",
          enqueuedAt: now,
        });
        return;
      }

      // GET /indexes/:uid/settings
      if (method === "GET" && subPath === "/settings") {
        sendJson(res, 200, index.settings);
        return;
      }

      // PATCH /indexes/:uid/settings
      if (method === "PATCH" && subPath === "/settings") {
        if (isPlainRecord(body)) {
          index.settings = { ...index.settings, ...body };
        }
        taskCounter += 1;
        sendJson(res, 202, {
          taskUid: taskCounter,
          indexUid,
          status: "enqueued",
          type: "settingsUpdate",
          enqueuedAt: now,
        });
        return;
      }

      // POST /indexes/:uid/documents
      if (method === "POST" && subPath === "/documents") {
        const pkParam = parsedUrl.searchParams.get("primaryKey");
        if (pkParam && !index.primaryKey) {
          index.primaryKey = pkParam;
        }
        const pk = index.primaryKey ?? "id";
        if (Array.isArray(body)) {
          for (const item of body) {
            if (!isPlainRecord(item)) continue;
            const idVal = item[pk];
            if (typeof idVal === "string" || typeof idVal === "number") {
              index.documents.set(String(idVal), item);
            }
          }
        }
        taskCounter += 1;
        sendJson(res, 202, {
          taskUid: taskCounter,
          indexUid,
          status: "enqueued",
          type: "documentAdditionOrUpdate",
          enqueuedAt: now,
        });
        return;
      }

      // POST /indexes/:uid/documents/delete-batch
      if (method === "POST" && subPath === "/documents/delete-batch") {
        if (Array.isArray(body)) {
          for (const id of body) {
            index.documents.delete(String(id));
          }
        }
        taskCounter += 1;
        sendJson(res, 202, {
          taskUid: taskCounter,
          indexUid,
          status: "enqueued",
          type: "documentDeletion",
          enqueuedAt: now,
        });
        return;
      }

      const docMatch = /^\/documents\/([^/]+)$/.exec(subPath);
      if (docMatch?.[1]) {
        const docId = decodeURIComponent(docMatch[1]);
        if (method === "GET") {
          const doc = index.documents.get(docId);
          if (!doc) {
            sendJson(res, 404, {
              message: `Document \`${docId}\` not found.`,
              code: "document_not_found",
              type: "invalid_request",
            });
            return;
          }
          sendJson(res, 200, doc);
          return;
        }
        if (method === "DELETE") {
          index.documents.delete(docId);
          taskCounter += 1;
          sendJson(res, 202, {
            taskUid: taskCounter,
            indexUid,
            status: "enqueued",
            type: "documentDeletion",
            enqueuedAt: now,
          });
          return;
        }
      }

      // POST /indexes/:uid/search
      if (method === "POST" && subPath === "/search") {
        const q =
          isPlainRecord(body) && typeof body["q"] === "string"
            ? body["q"].toLowerCase()
            : "";
        const filter =
          isPlainRecord(body) && typeof body["filter"] === "string"
            ? body["filter"]
            : undefined;
        const facets =
          isPlainRecord(body) && Array.isArray(body["facets"])
            ? body["facets"].filter((f): f is string => typeof f === "string")
            : undefined;
        const limit =
          isPlainRecord(body) && typeof body["limit"] === "number"
            ? body["limit"]
            : 20;
        const offset =
          isPlainRecord(body) && typeof body["offset"] === "number"
            ? body["offset"]
            : 0;

        let hits = [...index.documents.values()].filter((doc) => {
          if (q.length > 0 && !JSON.stringify(doc).toLowerCase().includes(q)) {
            return false;
          }
          if (filter) {
            const eqMatch = /^(\w+)\s*=\s*"?([^"]+)"?$/.exec(filter.trim());
            if (eqMatch?.[1] && eqMatch[2]) {
              if (String(doc[eqMatch[1]] ?? "") !== eqMatch[2]) {
                return false;
              }
            }
          }
          return true;
        });

        const totalHits = hits.length;
        let facetDistribution:
          | Record<string, Record<string, number>>
          | undefined;
        if (facets && facets.length > 0) {
          facetDistribution = {};
          for (const facet of facets) {
            const counts: Record<string, number> = {};
            for (const doc of hits) {
              const val = doc[facet];
              if (typeof val === "string" || typeof val === "number") {
                const key = String(val);
                counts[key] = (counts[key] ?? 0) + 1;
              }
            }
            facetDistribution[facet] = counts;
          }
        }

        hits = hits.slice(offset, offset + limit);
        sendJson(res, 200, {
          hits,
          query: q,
          processingTimeMs: 1,
          limit,
          offset,
          estimatedTotalHits: totalHits,
          ...(facetDistribution !== undefined ? { facetDistribution } : {}),
        });
        return;
      }

      sendJson(res, 404, {
        message: `Unhandled path ${method} ${pathname}`,
        code: "not_found",
        type: "invalid_request",
      });
    })();
  });

  return server;
}

async function listenHttp(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== "string");
  return `http://127.0.0.1:${addr.port}`;
}

async function closeHttp(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe("@moonrake/plugin-meilisearch", () => {
  it("serializes a valid manifest with panels, migration snapshot, and zero K8s permissions", () => {
    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
    });
    assert.equal(manifest.name, "meilisearch");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.declaredPermissions, undefined);
    assert.equal(manifest.componentTypes.length, 1);

    const st = manifest.componentTypes[0];
    assert.ok(st);
    assert.equal(st.id, "meilisearch");
    assert.equal(st.schemaVersion, 1);
    assert.equal(st.chart, "charts/meilisearch");
    assert.deepEqual(
      st.outputs.map((o) => ({ name: o.name, sensitive: o.sensitive })),
      [
        { name: "MEILI_HOST", sensitive: false },
        { name: "MEILI_URL", sensitive: false },
        { name: "MEILI_MASTER_KEY", sensitive: true },
      ],
    );

    assert.deepEqual(
      manifest.actions.map((a) => ({
        id: a.id,
        role: a.role,
        mutating: a.mutating,
      })),
      [
        { id: "list-indexes", role: "viewer", mutating: false },
        { id: "search", role: "viewer", mutating: false },
        { id: "get-settings", role: "viewer", mutating: false },
        { id: "add-documents", role: "editor", mutating: true },
        { id: "delete-document", role: "editor", mutating: true },
        { id: "create-index", role: "editor", mutating: true },
      ],
    );

    assert.equal(manifest.panels.length, 1);
    assert.equal(manifest.panels[0]?.id, "playground");
    assert.deepEqual(manifest.panels[0]?.componentTypes, ["meilisearch"]);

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
        can: createCanProxy<typeof plugin.actions>(new Set(["list-indexes"])),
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

    // Verify Drizzle-style migration journal & v1 snapshot match compiled Zod schema.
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

  it("communicates with Meilisearch REST API via meiliClient", async () => {
    const masterKey = "meili-test-master-key-1234";
    const mockServer = createMockMeiliServer(masterKey);
    const meiliUrl = await listenHttp(mockServer);

    try {
      const client = meiliClient.create({ url: meiliUrl, masterKey });

      const createTask = await client.createIndex({
        uid: "books",
        primaryKey: "id",
      });
      assert.equal(createTask.type, "indexCreation");
      assert.equal(createTask.indexUid, "books");

      await client.addDocuments({
        indexUid: "books",
        documents: [
          { id: "1", title: "Dune", genre: "Sci-Fi", year: 1965 },
          { id: "2", title: "Neuromancer", genre: "Sci-Fi", year: 1984 },
          { id: "3", title: "Clean Code", genre: "Tech", year: 2008 },
        ],
      });

      const doc = await client.getDocument({
        indexUid: "books",
        documentId: "1",
      });
      assert.equal(doc["title"], "Dune");

      const searchRes = await client.search({
        indexUid: "books",
        query: "",
        filter: 'genre = "Sci-Fi"',
        facets: ["genre"],
        limit: 10,
      });
      assert.equal(searchRes.estimatedTotalHits, 2);
      assert.equal(searchRes.hits.length, 2);
      assert.deepEqual(searchRes.facetDistribution, {
        genre: { "Sci-Fi": 2 },
      });

      await client.updateSettings({
        indexUid: "books",
        settings: { displayedAttributes: ["id", "title", "genre"] },
      });
      const settingsRes = await client.getSettings({ indexUid: "books" });
      assert.deepEqual(settingsRes["displayedAttributes"], [
        "id",
        "title",
        "genre",
      ]);

      await client.deleteDocument({
        indexUid: "books",
        documentId: "2",
      });
      await assert.rejects(
        () => client.getDocument({ indexUid: "books", documentId: "2" }),
        (err: unknown) =>
          err instanceof MeilisearchApiError &&
          err.response.status === 404 &&
          err.cause?.code === "document_not_found",
      );

      await client.deleteIndex({ uid: "books" });
      const listed = await client.listIndexes();
      assert.equal(listed.total, 0);

      // Invalid master key rejected
      const badClient = meiliClient.create({
        url: meiliUrl,
        masterKey: "wrong-key",
      });
      await assert.rejects(
        () => badClient.listIndexes(),
        (err: unknown) =>
          err instanceof MeilisearchApiError &&
          err.response.status === 401 &&
          err.cause?.code === "invalid_api_key",
      );
    } finally {
      await closeHttp(mockServer);
    }
  });

  it("executes actions in-process via createTestCaller and maps PluginErrors", async () => {
    const masterKey = "meili-caller-secret";
    const mockMeili = createMockMeiliServer(masterKey);
    const meiliUrl = await listenHttp(mockMeili);

    try {
      const caller = createTestCaller(plugin, {
        component: "search",
        componentType: "meilisearch",
        outputs: {
          MEILI_URL: meiliUrl,
          MEILI_MASTER_KEY: masterKey,
        },
      });

      const created = await caller.createIndex({
        uid: "articles",
        primaryKey: "id",
      });
      assert.equal(created.indexUid, "articles");

      await caller.addDocuments({
        indexUid: "articles",
        documents: [{ id: "a1", title: "Hello Meilisearch", tag: "intro" }],
      });

      const listed = await caller.listIndexes();
      assert.equal(listed.total, 1);

      const searched = await caller.search({
        indexUid: "articles",
        query: "meilisearch",
      });
      assert.equal(searched.estimatedTotalHits, 1);

      // Missing outputs -> PluginError(PRECONDITION_FAILED)
      const unconfiguredCaller = createTestCaller(plugin, {
        component: "search",
        componentType: "meilisearch",
        outputs: {},
      });
      await assert.rejects(
        () => unconfiguredCaller.listIndexes(),
        (err: unknown) =>
          err instanceof PluginError && err.code === "PRECONDITION_FAILED",
      );

      // Invalid API key -> PluginError(UNAUTHORIZED)
      const badAuthCaller = createTestCaller(plugin, {
        component: "search",
        componentType: "meilisearch",
        outputs: {
          MEILI_URL: meiliUrl,
          MEILI_MASTER_KEY: "bad-key",
        },
      });
      await assert.rejects(
        () => badAuthCaller.listIndexes(),
        (err: unknown) =>
          err instanceof PluginError && err.code === "UNAUTHORIZED",
      );
    } finally {
      await closeHttp(mockMeili);
    }
  });

  it("round-trips all actions over ConnectRPC via createTestServer", async () => {
    const masterKey = "meili-rpc-secret-key";
    const pluginToken = "moonrake-plugin-rpc-token";
    const mockMeili = createMockMeiliServer(masterKey);
    const meiliUrl = await listenHttp(mockMeili);

    const outputs = {
      MEILI_URL: meiliUrl,
      MEILI_MASTER_KEY: masterKey,
    };

    const testServer = await createTestServer(plugin, {
      token: pluginToken,
      context: {
        project: "demo",
        environment: "prod",
        namespace: "demo-prod",
        component: "search",
        componentType: "meilisearch",
        actor: { user: "alice", groups: ["editors"] },
        outputs,
      },
    });

    try {
      // 1. Health RPC
      const healthRes = await fetch(
        `${testServer.url}/moonrake.plugin.v1.PluginService/Health`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "connect-protocol-version": "1",
          },
          body: "{}",
        },
      );
      assert.equal(healthRes.status, 200);
      const healthBody: unknown = await healthRes.json();
      assert.ok(isPlainRecord(healthBody));
      assert.equal(healthBody["status"], "ok");
      assert.equal(healthBody["pluginVersion"], "0.1.0");

      // 2. Auth enforcement
      const unauthRes = await fetch(
        `${testServer.url}/moonrake.plugin.v1.PluginService/InvokeAction`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "connect-protocol-version": "1",
          },
          body: JSON.stringify({
            action: "list-indexes",
            context: { componentType: "meilisearch", outputs },
            payloadJson: "{}",
          }),
        },
      );
      assert.equal(unauthRes.status, 401);

      // 3. createIndex
      const created = await testServer.caller.createIndex({
        uid: "movies",
        primaryKey: "id",
      });
      assert.equal(created.indexUid, "movies");

      // 4. addDocuments
      await testServer.caller.addDocuments({
        indexUid: "movies",
        documents: [
          { id: "m1", title: "Blade Runner", genre: "Sci-Fi" },
          { id: "m2", title: "Arrival", genre: "Sci-Fi" },
        ],
      });

      // 5. listIndexes
      const listed = await testServer.caller.listIndexes();
      assert.equal(listed.total, 1);

      // 6. search
      const searched = await testServer.caller.search({
        indexUid: "movies",
        query: "runner",
        facets: ["genre"],
      });
      assert.equal(searched.estimatedTotalHits, 1);
      assert.deepEqual(searched.facetDistribution, { genre: { "Sci-Fi": 1 } });

      // 7. getSettings
      const settingsRes = await testServer.caller.getSettings({
        indexUid: "movies",
      });
      assert.equal(settingsRes.indexUid, "movies");

      // 8. deleteDocument
      await testServer.caller.deleteDocument({
        indexUid: "movies",
        documentId: "m1",
      });

      const afterDelete = await testServer.caller.search({
        indexUid: "movies",
        query: "",
      });
      assert.equal(afterDelete.estimatedTotalHits, 1);

      // 9. Input validation error rejected by ConnectRPC
      await assert.rejects(() =>
        testServer.caller.createIndex({ uid: "bad uid with spaces!" }),
      );
    } finally {
      await testServer.close();
      await closeHttp(mockMeili);
    }
  });
});
