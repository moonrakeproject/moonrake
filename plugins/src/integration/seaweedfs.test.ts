import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

describe("@moonrake/plugins (seaweedfs) integration", () => {
  const t = testPlugin(plugin);

  it("runs SigV4 bucket/object CRUD, streaming binary download, and auth errors against live SeaweedFS", async () => {
    await using instance = await t.component("seaweedfs").start();

    const bucket = "integration-media";
    const key = "artifacts/payload.bin";

    // 1. seaweedfs.buckets.create -> seaweedfs.buckets.list
    const created = await instance.actions.seaweedfs.buckets.create({ bucket });
    assert.deepEqual(created, { bucket, created: true });

    const bucketsRes = await instance.actions.seaweedfs.buckets.list();
    assert.ok(
      bucketsRes.buckets.some((b) => b.name === bucket),
      `Expected bucket "${bucket}" in buckets.list result`,
    );

    // 2. seaweedfs.objects.upload (multi-KB binary payload with all byte values 0x00..0xff)
    const payloadSize = 64 * 1024 + 137;
    const expectedBytes = Buffer.alloc(payloadSize);
    for (let i = 0; i < payloadSize; i += 1) {
      expectedBytes[i] = (i * 31 + 17) & 0xff;
    }

    const uploaded = await instance.actions.seaweedfs.objects.upload({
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

    // 3. seaweedfs.objects.list (root prefix + nested folder listing)
    const rootList = await instance.actions.seaweedfs.objects.list({
      bucket,
      prefix: "",
      delimiter: "/",
    });
    assert.ok(
      rootList.prefixes.includes("artifacts/"),
      `Expected "artifacts/" common prefix, got ${JSON.stringify(rootList.prefixes)}`,
    );

    const nestedList = await instance.actions.seaweedfs.objects.list({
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

    // 4. seaweedfs.objects.download over ConnectRPC StreamAction (byte-for-byte match)
    const events = [];
    const chunks: Buffer[] = [];
    for await (const ev of instance.actions.seaweedfs.objects.download({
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

    // 5. seaweedfs.objects.del -> seaweedfs.buckets.del -> verify cleanup
    const delObj = await instance.actions.seaweedfs.objects.del({
      bucket,
      key,
    });
    assert.deepEqual(delObj, { bucket, key, deleted: true });

    const afterObjDelete = await instance.actions.seaweedfs.objects.list({
      bucket,
      prefix: "",
      delimiter: "",
    });
    assert.equal(afterObjDelete.objects.length, 0);

    const delBucket = await instance.actions.seaweedfs.buckets.del({ bucket });
    assert.deepEqual(delBucket, { bucket, deleted: true });

    const finalBuckets = await instance.actions.seaweedfs.buckets.list();
    assert.equal(
      finalBuckets.buckets.some((b) => b.name === bucket),
      false,
    );

    // 6. Invalid SigV4 credentials map to PluginError("FORBIDDEN")
    const badAuth = instance.with({
      outputs: { S3_SECRET_ACCESS_KEY: "definitely-wrong-secret-key" },
    });
    await assert.rejects(
      () => badAuth.actions.seaweedfs.buckets.list(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
  });
});
