import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
import { migrations } from "./migrations/index.ts";
import { plugin } from "./plugin.ts";
import { S3ClientError, s3Client } from "./s3_client.ts";

interface StoredObject {
  key: string;
  body: Buffer;
  contentType: string;
  etag: string;
  lastModified: string;
}

interface StoredBucket {
  name: string;
  creationDate: string;
  objects: Map<string, StoredObject>;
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

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function parseAmzDate(amzDate: string): Date {
  // YYYYMMDDTHHMMSSZ -> YYYY-MM-DDTHH:MM:SSZ
  const iso = `${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`;
  return new Date(iso);
}

async function readRequestBytes(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    if (Buffer.isBuffer(chunk)) {
      chunks.push(chunk);
    } else if (typeof chunk === "string") {
      chunks.push(Buffer.from(chunk, "utf8"));
    }
  }
  return Buffer.concat(chunks);
}

function createMockS3Server(args: {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}) {
  const buckets = new Map<string, StoredBucket>();
  const now = "2026-01-01T00:00:00.000Z";

  const sendXml = (
    res: http.ServerResponse,
    status: number,
    xml: string,
  ): void => {
    res.writeHead(status, { "content-type": "application/xml" });
    res.end(xml);
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const body = await readRequestBytes(req);
      const authHeader = req.headers["authorization"];
      const amzDate = req.headers["x-amz-date"];
      const payloadHash = req.headers["x-amz-content-sha256"];
      const host = req.headers["host"] ?? "127.0.0.1";

      if (
        typeof authHeader !== "string" ||
        typeof amzDate !== "string" ||
        typeof payloadHash !== "string"
      ) {
        sendXml(
          res,
          403,
          "<Error><Code>AccessDenied</Code><Message>Missing SigV4 headers</Message></Error>",
        );
        return;
      }

      // Verify SigV4 signature matches expected credentials.
      const reqUrl = new URL(req.url ?? "/", `http://${host}`);
      const extraHeaders: Record<string, string> = {};
      if (typeof req.headers["content-type"] === "string") {
        extraHeaders["content-type"] = req.headers["content-type"];
      }
      const expected = s3Client.signRequest({
        method: req.method ?? "GET",
        url: reqUrl,
        region: args.region,
        accessKeyId: args.accessKeyId,
        secretAccessKey: args.secretAccessKey,
        headers: extraHeaders,
        body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
        now: parseAmzDate(amzDate),
      });

      if (authHeader !== expected.headers["authorization"]) {
        sendXml(
          res,
          403,
          "<Error><Code>SignatureDoesNotMatch</Code><Message>SigV4 signature mismatch</Message></Error>",
        );
        return;
      }

      const method = req.method ?? "GET";
      const pathParts = reqUrl.pathname
        .replace(/^\/+/, "")
        .split("/")
        .filter((p) => p.length > 0)
        .map((p) => decodeURIComponent(p));

      // GET / -> ListBuckets
      if (method === "GET" && pathParts.length === 0) {
        const items = [...buckets.values()]
          .map(
            (b) =>
              `<Bucket><Name>${escapeXml(b.name)}</Name><CreationDate>${b.creationDate}</CreationDate></Bucket>`,
          )
          .join("");
        sendXml(
          res,
          200,
          `<?xml version="1.0" encoding="UTF-8"?><ListAllMyBucketsResult><Buckets>${items}</Buckets></ListAllMyBucketsResult>`,
        );
        return;
      }

      const bucketName = pathParts[0] ?? "";
      const key = pathParts.slice(1).join("/");

      // Bucket operations: /:bucket
      if (key.length === 0) {
        if (method === "PUT") {
          if (!buckets.has(bucketName)) {
            buckets.set(bucketName, {
              name: bucketName,
              creationDate: now,
              objects: new Map(),
            });
          }
          res.writeHead(200);
          res.end();
          return;
        }
        if (method === "DELETE") {
          const existing = buckets.get(bucketName);
          if (!existing) {
            sendXml(
              res,
              404,
              "<Error><Code>NoSuchBucket</Code><Message>Bucket does not exist</Message></Error>",
            );
            return;
          }
          if (existing.objects.size > 0) {
            sendXml(
              res,
              409,
              "<Error><Code>BucketNotEmpty</Code><Message>Bucket is not empty</Message></Error>",
            );
            return;
          }
          buckets.delete(bucketName);
          res.writeHead(204);
          res.end();
          return;
        }
        if (method === "GET") {
          const existing = buckets.get(bucketName);
          if (!existing) {
            sendXml(
              res,
              404,
              "<Error><Code>NoSuchBucket</Code><Message>Bucket does not exist</Message></Error>",
            );
            return;
          }
          const prefix = reqUrl.searchParams.get("prefix") ?? "";
          const delimiter = reqUrl.searchParams.get("delimiter") ?? "";
          const commonPrefixes = new Set<string>();
          const contents: StoredObject[] = [];

          for (const obj of existing.objects.values()) {
            if (!obj.key.startsWith(prefix)) continue;
            const remainder = obj.key.slice(prefix.length);
            if (delimiter.length > 0) {
              const idx = remainder.indexOf(delimiter);
              if (idx !== -1) {
                commonPrefixes.add(
                  `${prefix}${remainder.slice(0, idx + delimiter.length)}`,
                );
                continue;
              }
            }
            contents.push(obj);
          }

          const contentsXml = contents
            .map(
              (o) =>
                `<Contents><Key>${escapeXml(o.key)}</Key><LastModified>${o.lastModified}</LastModified><ETag>"${o.etag}"</ETag><Size>${o.body.byteLength}</Size></Contents>`,
            )
            .join("");
          const prefixesXml = [...commonPrefixes]
            .sort()
            .map(
              (p) =>
                `<CommonPrefixes><Prefix>${escapeXml(p)}</Prefix></CommonPrefixes>`,
            )
            .join("");
          sendXml(
            res,
            200,
            `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${escapeXml(bucketName)}</Name><Prefix>${escapeXml(prefix)}</Prefix><IsTruncated>false</IsTruncated>${contentsXml}${prefixesXml}</ListBucketResult>`,
          );
          return;
        }
      }

      // Object operations: /:bucket/:key
      const bucket = buckets.get(bucketName);
      if (!bucket) {
        sendXml(
          res,
          404,
          "<Error><Code>NoSuchBucket</Code><Message>Bucket does not exist</Message></Error>",
        );
        return;
      }

      if (method === "PUT") {
        const etag = createHash("md5").update(body).digest("hex");
        const contentType =
          typeof req.headers["content-type"] === "string"
            ? req.headers["content-type"]
            : "application/octet-stream";
        bucket.objects.set(key, {
          key,
          body,
          contentType,
          etag,
          lastModified: now,
        });
        res.writeHead(200, { etag: `"${etag}"` });
        res.end();
        return;
      }

      if (method === "GET") {
        const obj = bucket.objects.get(key);
        if (!obj) {
          sendXml(
            res,
            404,
            "<Error><Code>NoSuchKey</Code><Message>Object does not exist</Message></Error>",
          );
          return;
        }
        res.writeHead(200, {
          "content-type": obj.contentType,
          "content-length": String(obj.body.byteLength),
          etag: `"${obj.etag}"`,
        });
        // Write in small chunks to exercise streaming readers.
        const chunkSize = 16;
        for (
          let offset = 0;
          offset < obj.body.byteLength;
          offset += chunkSize
        ) {
          res.write(obj.body.subarray(offset, offset + chunkSize));
        }
        res.end();
        return;
      }

      if (method === "DELETE") {
        bucket.objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }

      sendXml(
        res,
        405,
        "<Error><Code>MethodNotAllowed</Code><Message>Unsupported method</Message></Error>",
      );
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
          component: "storage",
          componentType: "seaweedfs",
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

function encodeConnectStreamFrame(payload: unknown): Uint8Array<ArrayBuffer> {
  const jsonBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const buf = new ArrayBuffer(5 + jsonBytes.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, 0x00);
  view.setUint32(1, jsonBytes.byteLength, false);
  const bytes = new Uint8Array(buf);
  bytes.set(jsonBytes, 5);
  return bytes;
}

function decodeConnectStreamFrames(
  raw: Uint8Array,
): Array<{ flags: number; body: Record<string, unknown> }> {
  const frames: Array<{ flags: number; body: Record<string, unknown> }> = [];
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  let offset = 0;
  while (offset + 5 <= raw.byteLength) {
    const flags = view.getUint8(offset);
    const length = view.getUint32(offset + 1, false);
    offset += 5;
    const slice = raw.subarray(offset, offset + length);
    offset += length;
    const text = new TextDecoder().decode(slice);
    const parsed: unknown = JSON.parse(text);
    assert.ok(isPlainRecord(parsed));
    frames.push({ flags, body: parsed });
  }
  return frames;
}

describe("@moonrake/plugin-seaweedfs", () => {
  it("serializes a valid manifest with matching schema snapshot and zero K8s permissions", () => {
    const manifest = serializeManifest(plugin);
    assert.equal(manifest.name, "seaweedfs");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.declaredPermissions, undefined);
    assert.equal(manifest.componentTypes.length, 1);

    const st = manifest.componentTypes[0];
    assert.ok(st);
    assert.equal(st.id, "seaweedfs");
    assert.equal(st.schemaVersion, 1);
    assert.equal(st.chart, "charts/seaweedfs");
    assert.deepEqual(
      st.outputs.map((o) => ({ name: o.name, sensitive: o.sensitive })),
      [
        { name: "S3_ENDPOINT", sensitive: false },
        { name: "S3_REGION", sensitive: false },
        { name: "S3_PUBLIC_URL", sensitive: false },
        { name: "S3_ACCESS_KEY_ID", sensitive: true },
        { name: "S3_SECRET_ACCESS_KEY", sensitive: true },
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
          id: "list-buckets",
          role: "viewer",
          mutating: false,
          streaming: false,
        },
        {
          id: "create-bucket",
          role: "editor",
          mutating: true,
          streaming: false,
        },
        {
          id: "delete-bucket",
          role: "editor",
          mutating: true,
          streaming: false,
        },
        {
          id: "list-objects",
          role: "viewer",
          mutating: false,
          streaming: false,
        },
        {
          id: "upload-object",
          role: "editor",
          mutating: true,
          streaming: false,
        },
        {
          id: "download-object",
          role: "viewer",
          mutating: false,
          streaming: true,
        },
        {
          id: "delete-object",
          role: "editor",
          mutating: true,
          streaming: false,
        },
      ],
    );

    assert.equal(manifest.panels.length, 1);
    assert.equal(manifest.panels[0]?.id, "buckets");
    assert.equal(manifest.panels[0]?.entrypoint, "src/panels/buckets.tsx");

    // Verify committed schema snapshot matches compiled Zod schema.
    const here = dirname(fileURLToPath(import.meta.url));
    const snapshotPath = join(
      here,
      "..",
      ".moonrake",
      "snapshots",
      "seaweedfs.schema.json",
    );
    const snapshotRaw: unknown = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.ok(isPlainRecord(snapshotRaw));
    assert.equal(snapshotRaw["schemaVersion"], st.schemaVersion);
    assert.deepEqual(
      canonicalizeJson(snapshotRaw["schema"]),
      canonicalizeJson(st.settingsSchema),
    );
  });

  it("produces deterministic AWS SigV4 headers and canonical requests", () => {
    const signed = s3Client.signRequest({
      method: "GET",
      url: new URL(
        "http://s3.local:8333/my-bucket?prefix=docs%2F&list-type=2&delimiter=%2F",
      ),
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      now: new Date("2026-05-15T12:30:00Z"),
    });

    assert.equal(signed.headers["x-amz-date"], "20260515T123000Z");
    assert.equal(
      signed.headers["x-amz-content-sha256"],
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    assert.match(
      signed.headers["authorization"] ?? "",
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20260515\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[a-f0-9]{64}$/,
    );
    // Query parameters must be sorted lexicographically by key.
    assert.ok(
      signed.canonicalRequest.includes(
        "delimiter=%2F&list-type=2&prefix=docs%2F",
      ),
    );
  });

  it("performs bucket/object CRUD and streamed downloads via s3Client", async () => {
    const creds = {
      region: "us-east-1",
      accessKeyId: "TESTACCESSKEY1234567",
      secretAccessKey: "TestSecretAccessKeyValue1234567890abcdef",
    };
    const mockS3 = createMockS3Server(creds);
    const endpoint = await listenHttp(mockS3);

    try {
      const client = s3Client.create({ endpoint, ...creds });

      await client.createBucket({ bucket: "assets" });
      const bucketsRes = await client.listBuckets();
      assert.deepEqual(
        bucketsRes.buckets.map((b) => b.name),
        ["assets"],
      );

      const content = new TextEncoder().encode(
        "Hello SeaweedFS streaming S3 client — chunked payload verification!",
      );
      const putRes = await client.putObject({
        bucket: "assets",
        key: "reports/2026/summary.txt",
        body: content,
        contentType: "text/plain",
      });
      assert.equal(putRes.size, content.byteLength);
      assert.ok(putRes.etag.length > 0);

      await client.putObject({
        bucket: "assets",
        key: "readme.md",
        body: new TextEncoder().encode("# Assets"),
        contentType: "text/markdown",
      });

      const rootList = await client.listObjects({
        bucket: "assets",
        prefix: "",
        delimiter: "/",
      });
      assert.deepEqual(rootList.prefixes, ["reports/"]);
      assert.deepEqual(
        rootList.objects.map((o) => o.key),
        ["readme.md"],
      );

      const streamRes = await client.getObjectStream({
        bucket: "assets",
        key: "reports/2026/summary.txt",
      });
      assert.equal(streamRes.contentType, "text/plain");
      const downloadedChunks: Buffer[] = [];
      for await (const chunk of streamRes.stream) {
        downloadedChunks.push(Buffer.from(chunk));
      }
      assert.equal(
        Buffer.concat(downloadedChunks).toString("utf8"),
        "Hello SeaweedFS streaming S3 client — chunked payload verification!",
      );

      await client.deleteObject({
        bucket: "assets",
        key: "reports/2026/summary.txt",
      });
      await client.deleteObject({ bucket: "assets", key: "readme.md" });
      await client.deleteBucket({ bucket: "assets" });

      // Bad credentials rejected by SigV4 check.
      const badClient = s3Client.create({
        endpoint,
        region: creds.region,
        accessKeyId: creds.accessKeyId,
        secretAccessKey: "wrong-secret",
      });
      await assert.rejects(
        () => badClient.listBuckets(),
        (err: unknown) =>
          err instanceof S3ClientError &&
          err.status === 403 &&
          err.code === "SignatureDoesNotMatch",
      );
    } finally {
      await closeHttp(mockS3);
    }
  });

  it("round-trips unary CRUD and streaming download-object over ConnectRPC", async () => {
    const creds = {
      region: "eu-central-1",
      accessKeyId: "RPCACCESSKEY12345678",
      secretAccessKey: "RpcSecretAccessKeyValue1234567890abcdefg",
    };
    const pluginToken = "moonrake-seaweedfs-rpc-token";
    const mockS3 = createMockS3Server(creds);
    const endpoint = await listenHttp(mockS3);

    const pluginServer = createPluginServer({
      plugin,
      migrations,
      token: pluginToken,
    });
    const addr = await pluginServer.listen(0);

    try {
      const outputs = {
        S3_ENDPOINT: endpoint,
        S3_REGION: creds.region,
        S3_PUBLIC_URL: endpoint,
        S3_ACCESS_KEY_ID: creds.accessKeyId,
        S3_SECRET_ACCESS_KEY: creds.secretAccessKey,
      };

      // 1. Auth enforcement
      const unauth = await connectInvoke({
        baseUrl: addr.url,
        action: "list-buckets",
        outputs,
        payload: {},
      });
      assert.equal(unauth.status, 401);

      // 2. create-bucket
      const created = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "create-bucket",
        outputs,
        payload: { bucket: "media" },
      });
      assert.equal(created.status, 200);

      // 3. upload-object (binary payload as base64)
      const binaryPayload = Buffer.from(
        "PNG-binary-test-payload-0123456789-abcdefghijklmnopqrstuvwxyz-stream!",
        "utf8",
      );
      const uploaded = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "upload-object",
        outputs,
        payload: {
          bucket: "media",
          key: "images/banner.bin",
          content: binaryPayload.toString("base64"),
          encoding: "base64",
          contentType: "application/octet-stream",
        },
      });
      assert.equal(uploaded.status, 200);

      // 4. list-objects with folder prefix
      const listed = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "list-objects",
        outputs,
        payload: { bucket: "media", prefix: "", delimiter: "/" },
      });
      assert.equal(listed.status, 200);
      const listedData: unknown = JSON.parse(String(listed.body["resultJson"]));
      assert.ok(isPlainRecord(listedData));
      assert.deepEqual(listedData["prefixes"], ["images/"]);

      // 5. StreamAction download-object (Connect streaming protocol)
      const streamReqBody = encodeConnectStreamFrame({
        action: "download-object",
        context: {
          project: "demo",
          environment: "prod",
          namespace: "demo-prod",
          component: "storage",
          componentType: "seaweedfs",
          actor: { user: "alice", groups: ["viewers"] },
          outputs,
        },
        payloadJson: JSON.stringify({
          bucket: "media",
          key: "images/banner.bin",
        }),
      });

      const streamRes = await fetch(
        `${addr.url}/moonrake.plugin.v1.PluginService/StreamAction`,
        {
          method: "POST",
          headers: {
            "content-type": "application/connect+json",
            "connect-protocol-version": "1",
            [PLUGIN_TOKEN_HEADER]: pluginToken,
          },
          body: streamReqBody,
        },
      );
      assert.equal(streamRes.status, 200);

      const rawFrames = new Uint8Array(await streamRes.arrayBuffer());
      const frames = decodeConnectStreamFrames(rawFrames);
      const messageFrames = frames.filter((f) => f.flags === 0x00);

      assert.ok(messageFrames.length >= 3);
      assert.equal(messageFrames[0]?.body["event"], "meta");

      const chunkBuffers: Buffer[] = [];
      for (const frame of messageFrames) {
        if (frame.body["event"] === "chunk") {
          const b64 = frame.body["binaryChunk"];
          assert.equal(typeof b64, "string");
          chunkBuffers.push(Buffer.from(String(b64), "base64"));
        }
      }
      assert.ok(chunkBuffers.length > 0);
      assert.deepEqual(Buffer.concat(chunkBuffers), binaryPayload);

      const lastMsg = messageFrames[messageFrames.length - 1];
      assert.equal(lastMsg?.body["event"], "done");
      const doneData: unknown = JSON.parse(String(lastMsg?.body["dataJson"]));
      assert.ok(isPlainRecord(doneData));
      assert.equal(doneData["bytesSent"], binaryPayload.byteLength);

      // 6. delete-object & delete-bucket
      const delObj = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "delete-object",
        outputs,
        payload: { bucket: "media", key: "images/banner.bin" },
      });
      assert.equal(delObj.status, 200);

      const delBucket = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "delete-bucket",
        outputs,
        payload: { bucket: "media" },
      });
      assert.equal(delBucket.status, 200);

      const emptyBuckets = await connectInvoke({
        baseUrl: addr.url,
        token: pluginToken,
        action: "list-buckets",
        outputs,
        payload: {},
      });
      const emptyParsed: unknown = JSON.parse(
        String(emptyBuckets.body["resultJson"]),
      );
      assert.ok(isPlainRecord(emptyParsed));
      assert.deepEqual(emptyParsed["buckets"], []);
    } finally {
      await pluginServer.close();
      await closeHttp(mockS3);
    }
  });
});
