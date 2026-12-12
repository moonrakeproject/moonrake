import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as http from "node:http";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { serializeManifest } from "@moonrake/plugin";
import {
  createPluginServer,
  PLUGIN_TOKEN_HEADER,
} from "@moonrake/plugin/server";
import { MeiliClientError, meiliClient } from "./meili_client.ts";
import { migrations } from "./migrations/index.ts";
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

async function connectInvoke(args: {
  baseUrl: string;
  token?: string;
  action: string;
  outputs: Record<string, string>;
  payload: unknown;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "connect-protocol-version": "1",
  };
  if (args.token !== undefined) {
    headers[PLUGIN_TOKEN_HEADER] = args.token;
  }
  const res = await fetch(
    `${args.baseUrl}/moonrake.plugin.v1.PluginService/InvokeAction`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: args.action,
        context: {
          project: "demo",
          environment: "prod",
          namespace: "demo-prod",
          component: "search",
          componentType: "meilisearch",
          actor: { user: "alice", groups: ["editors"] },
          outputs: args.outputs,
        },
        payloadJson: JSON.stringify(args.payload),
      }),
    },
  );
  const raw: unknown = await res.json();
  assert.ok(isPlainRecord(raw));
  return { status: res.status, body: raw };
}

describe("@moonrake/plugin-meilisearch", () => {
  it("serializes a valid manifest with matching schema snapshot and zero K8s permissions", () => {
    const manifest = serializeManifest(plugin);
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
    assert.equal(manifest.panels[0]?.entrypoint, "src/panels/playground.tsx");

    // Verify committed schema snapshot matches compiled Zod schema.
    const here = dirname(fileURLToPath(import.meta.url));
    const snapshotPath = join(
      here,
      "..",
      ".moonrake",
      "snapshots",
      "meilisearch.schema.json",
    );
    const snapshotRaw: unknown = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.ok(isPlainRecord(snapshotRaw));
    assert.equal(snapshotRaw["schemaVersion"], st.schemaVersion);
    assert.deepEqual(
      canonicalizeJson(snapshotRaw["schema"]),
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

      await client.deleteDocuments({
        indexUid: "books",
        documentIds: ["2"],
      });
      await assert.rejects(
        () => client.getDocument({ indexUid: "books", documentId: "2" }),
        (err: unknown) =>
          err instanceof MeiliClientError &&
          err.status === 404 &&
          err.code === "document_not_found",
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
          err instanceof MeiliClientError &&
          err.status === 401 &&
          err.code === "invalid_api_key",
      );
    } finally {
      await closeHttp(mockServer);
    }
  });

  it("round-trips all actions over createPluginServer ConnectRPC", async () => {
    const masterKey = "meili-rpc-secret-key";
    const pluginToken = "moonrake-plugin-rpc-token";
    const mockMeili = createMockMeiliServer(masterKey);
    const meiliUrl = await listenHttp(mockMeili);

    const pluginServer = createPluginServer({
      plugin,
      migrations,
      token: pluginToken,
    });
    const addr = await pluginServer.listen(0);

    try {
      // 1. Health RPC
      const healthRes = await fetch(
        `${addr.url}/moonrake.plugin.v1.PluginService/Health`,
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

      const outputs = {
        MEILI_URL: meiliUrl,
        MEILI_MASTER_KEY: masterKey,
      };

      // 2. Auth enforcement
      const unauth = await connectInvoke({
        baseUrl: addr.url,
        action: "list-indexes",
        outputs,
        payload: {},
      });
      assert.equal(unauth.status, 401);

      // 3. create-index
      const created = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "create-index",
        outputs,
        payload: { uid: "movies", primaryKey: "id" },
      });
      assert.equal(created.status, 200);
      assert.equal(typeof created.body["resultJson"], "string");
      const createdParsed: unknown = JSON.parse(
        String(created.body["resultJson"]),
      );
      assert.ok(isPlainRecord(createdParsed));
      assert.equal(createdParsed["indexUid"], "movies");

      // 4. add-documents
      const added = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "add-documents",
        outputs,
        payload: {
          indexUid: "movies",
          documents: [
            { id: "m1", title: "Blade Runner", genre: "Sci-Fi" },
            { id: "m2", title: "Arrival", genre: "Sci-Fi" },
          ],
        },
      });
      assert.equal(added.status, 200);

      // 5. list-indexes
      const listed = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "list-indexes",
        outputs,
        payload: {},
      });
      assert.equal(listed.status, 200);
      const listedParsed: unknown = JSON.parse(
        String(listed.body["resultJson"]),
      );
      assert.ok(isPlainRecord(listedParsed));
      assert.equal(listedParsed["total"], 1);

      // 6. search
      const searched = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "search",
        outputs,
        payload: {
          indexUid: "movies",
          query: "runner",
          facets: ["genre"],
        },
      });
      assert.equal(searched.status, 200);
      const searchedParsed: unknown = JSON.parse(
        String(searched.body["resultJson"]),
      );
      assert.ok(isPlainRecord(searchedParsed));
      assert.equal(searchedParsed["estimatedTotalHits"], 1);

      // 7. get-settings
      const settingsRes = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "get-settings",
        outputs,
        payload: { indexUid: "movies" },
      });
      assert.equal(settingsRes.status, 200);
      const settingsParsed: unknown = JSON.parse(
        String(settingsRes.body["resultJson"]),
      );
      assert.ok(isPlainRecord(settingsParsed));
      assert.equal(settingsParsed["indexUid"], "movies");

      // 8. delete-document
      const deleted = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "delete-document",
        outputs,
        payload: { indexUid: "movies", documentId: "m1" },
      });
      assert.equal(deleted.status, 200);

      const afterDelete = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "search",
        outputs,
        payload: { indexUid: "movies", query: "" },
      });
      const afterParsed: unknown = JSON.parse(
        String(afterDelete.body["resultJson"]),
      );
      assert.ok(isPlainRecord(afterParsed));
      assert.equal(afterParsed["estimatedTotalHits"], 1);

      // 9. Input validation error -> HTTP 400
      const invalid = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "create-index",
        outputs,
        payload: { uid: "bad uid with spaces!" },
      });
      assert.equal(invalid.status, 400);
    } finally {
      await pluginServer.close();
      await closeHttp(mockMeili);
    }
  });
});
