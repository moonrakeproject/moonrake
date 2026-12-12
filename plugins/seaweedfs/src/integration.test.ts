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

const SEAWEEDFS_IMAGE = "chrislusf/seaweedfs:3.80";
const S3_PORT = 8333;
const S3_REGION = "us-east-1";
const S3_ACCESS_KEY_ID = "MOONRAKETESTACCESS01";
const S3_SECRET_ACCESS_KEY = "MoonrakeTestSecretAccessKeyValue1234567890";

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

describe("@moonrake/plugin-seaweedfs integration (Testcontainers)", () => {
  let container: StartedTestContainer | undefined;
  let testServer: TestServer<typeof plugin> | undefined;
  let s3Endpoint = "";

  before(async () => {
    const s3Config = JSON.stringify({
      identities: [
        {
          name: "moonrake-integration",
          credentials: [
            {
              accessKey: S3_ACCESS_KEY_ID,
              secretKey: S3_SECRET_ACCESS_KEY,
            },
          ],
          actions: ["Admin", "Read", "List", "Tagging", "Write"],
        },
      ],
    });

    container = await new GenericContainer(SEAWEEDFS_IMAGE)
      .withCopyContentToContainer([
        {
          content: s3Config,
          target: "/etc/seaweedfs/s3.json",
        },
      ])
      .withCommand([
        "server",
        "-s3",
        `-s3.port=${S3_PORT}`,
        "-s3.config=/etc/seaweedfs/s3.json",
      ])
      .withExposedPorts(S3_PORT)
      .withWaitStrategy(
        Wait.forHttp("/", S3_PORT).forStatusCodeMatching(
          (status) => status === 200 || status === 403,
        ),
      )
      .start();

    s3Endpoint = `http://${container.getHost()}:${container.getMappedPort(S3_PORT)}`;

    testServer = await createTestServer(plugin, {
      token: "seaweedfs-integration-rpc-token",
      context: {
        project: "integration",
        environment: "test",
        namespace: "integration-test",
        component: "storage",
        componentType: "seaweedfs",
        actor: { user: "ci", groups: ["editors"] },
        outputs: {
          S3_ENDPOINT: s3Endpoint,
          S3_REGION,
          S3_PUBLIC_URL: s3Endpoint,
          S3_ACCESS_KEY_ID,
          S3_SECRET_ACCESS_KEY,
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

  it("performs SigV4-authenticated bucket/object CRUD and streamed binary download over ConnectRPC", async () => {
    assert.ok(testServer !== undefined);
    const bucket = "integration-media";
    const key = "artifacts/payload.bin";

    // 1. buckets.create -> buckets.list
    const created = await testServer.caller.buckets.create({ bucket });
    assert.deepEqual(created, { bucket, created: true });

    const bucketsRes = await testServer.caller.buckets.list();
    assert.ok(
      bucketsRes.buckets.some((b) => b.name === bucket),
      `Expected bucket "${bucket}" in buckets.list result`,
    );

    // 2. objects.upload (multi-KB binary payload with all byte values 0x00..0xff)
    const payloadSize = 64 * 1024 + 137;
    const expectedBytes = Buffer.alloc(payloadSize);
    for (let i = 0; i < payloadSize; i += 1) {
      expectedBytes[i] = (i * 31 + 17) & 0xff;
    }

    const uploaded = await testServer.caller.objects.upload({
      bucket,
      key,
      content: expectedBytes.toString("base64"),
      encoding: "base64",
      contentType: "application/octet-stream",
    });
    assert.equal(uploaded.bucket, bucket);
    assert.equal(uploaded.key, key);
    assert.equal(uploaded.size, payloadSize);
    assert.ok(uploaded.etag.length > 0, "Expected non-empty ETag on upload");

    // 3. objects.list (root prefix + nested folder listing)
    const rootList = await testServer.caller.objects.list({
      bucket,
      prefix: "",
      delimiter: "/",
    });
    assert.ok(
      rootList.prefixes.includes("artifacts/"),
      `Expected "artifacts/" common prefix, got ${JSON.stringify(rootList.prefixes)}`,
    );

    const nestedList = await testServer.caller.objects.list({
      bucket,
      prefix: "artifacts/",
      delimiter: "/",
    });
    const entry = nestedList.objects.find((obj) => obj.key === key);
    assert.ok(
      entry !== undefined,
      `Expected object "${key}" in objects.list result`,
    );
    assert.equal(entry.size, payloadSize);
    assert.equal(entry.etag, uploaded.etag);

    // 4. objects.download over ConnectRPC StreamAction (byte-for-byte match)
    const events = [];
    const chunks: Buffer[] = [];
    for await (const ev of testServer.caller.objects.download({
      bucket,
      key,
    })) {
      events.push(ev);
      if (ev.event === "chunk" && ev.binaryChunk !== undefined) {
        chunks.push(Buffer.from(ev.binaryChunk));
      }
    }

    assert.ok(events.length >= 3, "Expected meta, chunk(s), and done events");
    assert.equal(events[0]?.event, "meta");
    assert.equal(events[0]?.data?.bucket, bucket);
    assert.equal(events[0]?.data?.key, key);

    const downloaded = Buffer.concat(chunks);
    assert.equal(downloaded.byteLength, expectedBytes.byteLength);
    assert.deepEqual(downloaded, expectedBytes);

    const lastEvent = events[events.length - 1];
    assert.equal(lastEvent?.event, "done");
    assert.equal(lastEvent?.data?.bytesSent, payloadSize);

    // 5. objects.del -> buckets.del -> verify cleanup
    const delObj = await testServer.caller.objects.del({ bucket, key });
    assert.deepEqual(delObj, { bucket, key, deleted: true });

    const afterObjDelete = await testServer.caller.objects.list({
      bucket,
      prefix: "",
      delimiter: "",
    });
    assert.equal(afterObjDelete.objects.length, 0);

    const delBucket = await testServer.caller.buckets.del({ bucket });
    assert.deepEqual(delBucket, { bucket, deleted: true });

    const finalBuckets = await testServer.caller.buckets.list();
    assert.equal(
      finalBuckets.buckets.some((b) => b.name === bucket),
      false,
    );
  });

  it("rejects requests with invalid SigV4 credentials", async () => {
    const badOutputs = {
      S3_ENDPOINT: s3Endpoint,
      S3_REGION,
      S3_PUBLIC_URL: s3Endpoint,
      S3_ACCESS_KEY_ID,
      S3_SECRET_ACCESS_KEY: "definitely-wrong-secret-key",
    };

    const badCaller = createTestCaller(plugin, {
      component: "storage",
      componentType: "seaweedfs",
      outputs: badOutputs,
    });
    await assert.rejects(
      () => badCaller.buckets.list(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const badServer = await createTestServer(plugin, {
      token: "seaweedfs-bad-auth-rpc-token",
      context: {
        component: "storage",
        componentType: "seaweedfs",
        outputs: badOutputs,
      },
    });
    try {
      await assert.rejects(
        () => badServer.caller.buckets.list(),
        (err: unknown) => isConnectError(err) && err.code === 7,
      );
    } finally {
      await badServer.close();
    }
  });
});
