import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActionValidationError, PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

describe("@moonrake/plugins (valkey)", () => {
  const t = testPlugin(plugin);

  it("exposes valkey panels and actions in the unified manifest", () => {
    const manifest = t.validate({ uiEntry: "entry.js" });
    assert.equal(manifest.name, "moonrake");
    assert.deepEqual(
      manifest.panels
        .filter((p) => p.componentTypes.includes("valkey"))
        .map((p) => p.id),
      ["keys"],
    );
    assert.deepEqual(
      manifest.actions
        .filter((a) => a.id.startsWith("valkey-"))
        .map((a) => a.id),
      [
        "valkey-keys-scan",
        "valkey-keys-get",
        "valkey-keys-set",
        "valkey-keys-del",
        "valkey-stats-get",
      ],
    );
  });

  it("renders workload and outputs across rdb, aof, and none persistence modes", () => {
    const rdb = t
      .component("valkey", { persistence: "rdb", memoryMb: 256 })
      .with({
        project: "acme",
        environment: "prod",
        namespace: "acme-prod",
        component: "cache",
      });
    const password = rdb.secrets["password"];
    assert.ok(password && password.length === 32);
    assert.equal(rdb.workload.image, "valkey/valkey:8.1-alpine");
    assert.deepEqual(rdb.workload.args.slice(-3), ["--save", "60", "1"]);
    assert.equal(rdb.workload.volumes.length, 1);
    assert.equal(rdb.workload.volumes[0]?.mountPath, "/data");
    assert.equal(rdb.workload.volumes[0]?.size, "1Gi");
    assert.equal(rdb.outputs.VALKEY_HOST, "cache.acme-prod.svc");
    assert.equal(rdb.outputs.VALKEY_PORT, "6379");
    assert.equal(rdb.outputs.VALKEY_PASSWORD, password);
    assert.equal(
      rdb.outputs.VALKEY_URL,
      `redis://:${password}@cache.acme-prod.svc:6379`,
    );
    assert.equal(rdb.outputs.REDIS_URL, rdb.outputs.VALKEY_URL);

    const aof = t.component("valkey", {
      version: "8.0",
      persistence: "aof",
      memoryMb: 512,
      maxmemoryPolicy: "noeviction",
      storageSize: "5Gi",
    });
    assert.equal(aof.workload.image, "valkey/valkey:8.0-alpine");
    assert.ok(aof.workload.args.includes("512mb"));
    assert.ok(aof.workload.args.includes("noeviction"));
    assert.deepEqual(aof.workload.args.slice(-2), ["--appendonly", "yes"]);
    assert.equal(aof.workload.volumes.length, 1);
    assert.equal(aof.workload.volumes[0]?.size, "5Gi");

    const none = t.component("valkey", { persistence: "none" });
    assert.deepEqual(none.workload.args.slice(-2), ["--save", ""]);
    assert.equal(none.workload.volumes.length, 0);
  });

  it("enforces role-based panel visibility and RBAC action permissions", async () => {
    const cache = t.component("valkey").with({ component: "cache" });

    const viewer = cache.with({ role: "viewer" });
    assert.deepEqual(viewer.visiblePanels(), ["keys"]);
    await assert.rejects(
      () =>
        viewer.actions.valkey.keys.set({
          key: "session:1",
          type: "string",
          value: "ok",
        }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => viewer.actions.valkey.keys.del({ keys: ["session:1"] }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const none = cache.with({ role: "none" });
    assert.deepEqual(none.visiblePanels(), []);
    await assert.rejects(
      () => none.actions.valkey.stats.get(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    assert.deepEqual(
      cache.with({ allow: ["valkey.stats.get"] }).visiblePanels(),
      [],
    );
    assert.deepEqual(
      cache.with({ allow: ["valkey.keys.scan"] }).visiblePanels(),
      ["keys"],
    );
  });

  it("rejects invalid action inputs via Zod validation before connecting", async () => {
    const cache = t.component("valkey").with({ component: "cache" });

    await assert.rejects(
      () => cache.actions.valkey.keys.get({ key: "" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => cache.actions.valkey.keys.del({ keys: [] }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => cache.actions.valkey.keys.scan({ count: 0 }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () =>
        cache.actions.valkey.keys.set({
          key: "session:1",
          type: "string",
          value: "ok",
          ttlSeconds: 0,
        }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );
  });

  it("maps Redis auth, loading, and network errors via PluginError.fromError", () => {
    const wrongPass = PluginError.fromError(
      new Error("WRONGPASS invalid username-password pair"),
    );
    assert.equal(wrongPass.code, "UNAUTHORIZED");

    const noAuth = PluginError.fromError(
      new Error("NOAUTH Authentication required."),
    );
    assert.equal(noAuth.code, "UNAUTHORIZED");

    const loading = PluginError.fromError(
      new Error("LOADING Valkey is loading the dataset in memory"),
    );
    assert.equal(loading.code, "UNAVAILABLE");

    const connRefused = PluginError.fromError(
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6379"), {
        code: "ECONNREFUSED",
      }),
    );
    assert.equal(connRefused.code, "UNAVAILABLE");
  });
});
