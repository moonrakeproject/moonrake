import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActionValidationError, PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

describe("@moonrake/plugins (seaweedfs)", () => {
  const t = testPlugin(plugin);

  it("exposes seaweedfs panels and actions in the unified manifest", () => {
    const manifest = t.validate();
    assert.equal(manifest.name, "moonrake");
    assert.deepEqual(
      manifest.panels
        .filter((p) => p.componentTypes.includes("seaweedfs"))
        .map((p) => p.id),
      ["buckets"],
    );
    assert.deepEqual(
      manifest.actions
        .filter((a) => a.id.startsWith("seaweedfs-"))
        .map((a) => a.id),
      [
        "seaweedfs-buckets-list",
        "seaweedfs-buckets-create",
        "seaweedfs-buckets-del",
        "seaweedfs-objects-list",
        "seaweedfs-objects-upload",
        "seaweedfs-objects-download",
        "seaweedfs-objects-del",
      ],
    );
  });

  it("renders s3.json credentials file, optional publicDomain route, and S3_PUBLIC_URL fallback", () => {
    const internal = t.component("seaweedfs");
    assert.equal(internal.workload.image, "chrislusf/seaweedfs:3.85");
    assert.equal(internal.workload.route, undefined);
    assert.equal(internal.outputs.S3_PUBLIC_URL, internal.outputs.S3_ENDPOINT);
    assert.equal(internal.outputs.S3_REGION, "us-east-1");
    assert.equal(internal.secrets["accessKeyId"]?.length, 20);
    assert.equal(internal.secrets["secretAccessKey"]?.length, 40);

    const s3File = internal.workload.files.find(
      (f) => f.path === "/etc/seaweedfs/s3.json",
    );
    assert.ok(s3File !== undefined);
    assert.equal(s3File.secret, true);
    const parsedConfig: unknown = JSON.parse(s3File.content);
    assert.deepEqual(parsedConfig, {
      identities: [
        {
          name: "admin",
          credentials: [
            {
              accessKey: internal.outputs.S3_ACCESS_KEY_ID,
              secretKey: internal.outputs.S3_SECRET_ACCESS_KEY,
            },
          ],
          actions: ["Admin", "Read", "List", "Tagging", "Write"],
        },
      ],
    });

    const pub = t.component("seaweedfs", {
      publicDomain: "s3.example.com",
      s3Port: 9000,
      region: "eu-west-1",
      volumeSizeLimitMb: 2048,
    });
    assert.deepEqual(pub.workload.route, {
      host: "s3.example.com",
      port: 9000,
      pathPrefix: "",
      url: "http://s3.example.com",
    });
    assert.equal(pub.outputs.S3_PUBLIC_URL, "http://s3.example.com");
    assert.equal(pub.outputs.S3_REGION, "eu-west-1");
    assert.ok(pub.workload.args.includes("-s3.port=9000"));
    assert.ok(pub.workload.args.includes("-master.volumeSizeLimitMB=2048"));
  });

  it("enforces role-based panel visibility and RBAC action permissions", async () => {
    const instance = t.component("seaweedfs");

    const viewer = instance.with({ role: "viewer" });
    assert.deepEqual(viewer.visiblePanels(), ["buckets"]);
    await assert.rejects(
      () => viewer.actions.seaweedfs.buckets.create({ bucket: "media" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        viewer.actions.seaweedfs.objects.upload({
          bucket: "media",
          key: "hello.txt",
          content: "hello",
        }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const none = instance.with({ role: "none" });
    assert.deepEqual(none.visiblePanels(), []);
    await assert.rejects(
      () => none.actions.seaweedfs.buckets.list(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    assert.deepEqual(
      instance.with({ allow: ["seaweedfs.buckets.list"] }).visiblePanels(),
      ["buckets"],
    );
    assert.deepEqual(
      instance.with({ allow: ["seaweedfs.objects.list"] }).visiblePanels(),
      [],
    );
  });

  it("validates action inputs and rejects missing required outputs", async () => {
    const instance = t.component("seaweedfs");

    await assert.rejects(
      () =>
        instance.actions.seaweedfs.buckets.create({
          bucket: "INVALID_BUCKET!",
        }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () =>
        instance.actions.seaweedfs.objects.upload({
          bucket: "valid-bucket",
          key: "",
          content: "hello",
        }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    const missingOutputs = instance.with({
      outputs: { S3_ENDPOINT: "" },
    });
    await assert.rejects(
      () => missingOutputs.actions.seaweedfs.buckets.list(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
  });
});
