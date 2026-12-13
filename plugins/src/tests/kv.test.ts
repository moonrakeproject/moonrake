import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActionValidationError, PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import {
  execTransaction,
  type KvRedisLike,
  type KvTransactionLike,
  type KvTransactionResult,
  setKey,
} from "../actions/kv/keys/set.ts";
import plugin from "../plugin.ts";

type RecordedCommand = readonly [command: string, ...args: unknown[]];

interface FakeTransactionOptions {
  readonly execImpl?: (
    commands: readonly RecordedCommand[],
  ) => Promise<KvTransactionResult[] | null>;
}

class FakeTransaction implements KvTransactionLike {
  readonly commands: RecordedCommand[] = [];
  execCalls = 0;
  private readonly execImpl?: (
    commands: readonly RecordedCommand[],
  ) => Promise<KvTransactionResult[] | null>;

  constructor(options?: FakeTransactionOptions) {
    this.execImpl = options?.execImpl;
  }

  del(key: string): KvTransactionLike {
    this.commands.push(["del", key]);
    return this;
  }

  hset(key: string, entries: Record<string, string>): KvTransactionLike {
    this.commands.push(["hset", key, entries]);
    return this;
  }

  rpush(key: string, ...items: string[]): KvTransactionLike {
    this.commands.push(["rpush", key, ...items]);
    return this;
  }

  sadd(key: string, ...members: string[]): KvTransactionLike {
    this.commands.push(["sadd", key, ...members]);
    return this;
  }

  zadd(key: string, ...args: (string | number)[]): KvTransactionLike {
    this.commands.push(["zadd", key, ...args]);
    return this;
  }

  expire(key: string, seconds: number): KvTransactionLike {
    this.commands.push(["expire", key, seconds]);
    return this;
  }

  async exec(): Promise<KvTransactionResult[] | null> {
    this.execCalls += 1;
    if (this.execImpl !== undefined) {
      return this.execImpl(this.commands);
    }
    return this.commands.map(() => [null, "OK"]);
  }
}

class FakeRedis implements KvRedisLike {
  readonly directCommands: RecordedCommand[] = [];
  readonly transactions: FakeTransaction[] = [];
  private readonly execImpl?: (
    commands: readonly RecordedCommand[],
  ) => Promise<KvTransactionResult[] | null>;

  constructor(options?: FakeTransactionOptions) {
    this.execImpl = options?.execImpl;
  }

  async set(
    key: string,
    value: string,
    expiryMode?: "EX",
    seconds?: number,
  ): Promise<unknown> {
    if (expiryMode !== undefined && seconds !== undefined) {
      this.directCommands.push(["set", key, value, expiryMode, seconds]);
    } else {
      this.directCommands.push(["set", key, value]);
    }
    return "OK";
  }

  multi(): KvTransactionLike {
    const tx = new FakeTransaction({ execImpl: this.execImpl });
    this.transactions.push(tx);
    return tx;
  }
}

describe("@moonrake/plugins (kv)", () => {
  const t = testPlugin(plugin);

  it("exposes kv panels and actions in the unified manifest", () => {
    const manifest = t.validate({ uiEntry: "entry.js" });
    assert.equal(manifest.name, "moonrake");
    assert.deepEqual(
      manifest.panels
        .filter((p) => p.componentTypes.includes("kv"))
        .map((p) => p.id),
      ["keys"],
    );
    assert.deepEqual(
      manifest.actions.filter((a) => a.id.startsWith("kv-")).map((a) => a.id),
      [
        "kv-keys-scan",
        "kv-keys-get",
        "kv-keys-set",
        "kv-keys-del",
        "kv-stats-get",
      ],
    );
  });

  it("renders workload and outputs across rdb, aof, and none persistence modes", () => {
    const rdb = t.component("kv", { persistence: "rdb", memoryMb: 256 }).with({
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

    const aof = t.component("kv", {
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

    const none = t.component("kv", { persistence: "none" });
    assert.deepEqual(none.workload.args.slice(-2), ["--save", ""]);
    assert.equal(none.workload.volumes.length, 0);

    // Verify Redis provider option uses its own version enum and renders redis-server
    const redis = t
      .component("kv")
      .with({ provider: "redis", settings: { version: "7.4" } });
    assert.equal(redis.workload.image, "redis:7.4-alpine");
    assert.equal(redis.workload.args[0], "redis-server");
    assert.ok(redis.outputs.REDIS_URL.startsWith("redis://:"));
  });

  it("enforces role-based panel visibility and RBAC action permissions", async () => {
    const cache = t.component("kv").with({ component: "cache" });

    const viewer = cache.with({ role: "viewer" });
    assert.deepEqual(viewer.visiblePanels(), ["keys"]);
    await assert.rejects(
      () =>
        viewer.actions.kv.keys.set({
          key: "session:1",
          type: "string",
          value: "ok",
        }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => viewer.actions.kv.keys.del({ keys: ["session:1"] }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const none = cache.with({ role: "none" });
    assert.deepEqual(none.visiblePanels(), []);
    await assert.rejects(
      () => none.actions.kv.stats.get(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    assert.deepEqual(
      cache.with({ allow: ["kv.stats.get"] }).visiblePanels(),
      [],
    );
    assert.deepEqual(cache.with({ allow: ["kv.keys.scan"] }).visiblePanels(), [
      "keys",
    ]);
  });

  it("rejects invalid action inputs via Zod validation before connecting", async () => {
    const cache = t.component("kv").with({ component: "cache" });

    await assert.rejects(
      () => cache.actions.kv.keys.get({ key: "" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => cache.actions.kv.keys.del({ keys: [] }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => cache.actions.kv.keys.scan({ count: 0 }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () =>
        cache.actions.kv.keys.set({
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

  it("sets string keys atomically with a single SET command with or without TTL", async () => {
    const redis = new FakeRedis();

    const plain = await setKey({
      redis,
      key: "greeting",
      type: "string",
      value: "hello",
    });
    assert.deepEqual(plain, { key: "greeting", type: "string", ok: true });

    const withTtl = await setKey({
      redis,
      key: "config",
      type: "string",
      value: { enabled: true },
      ttlSeconds: 60,
    });
    assert.deepEqual(withTtl, { key: "config", type: "string", ok: true });

    assert.equal(redis.transactions.length, 0);
    assert.deepEqual(redis.directCommands, [
      ["set", "greeting", "hello"],
      ["set", "config", '{"enabled":true}', "EX", 60],
    ]);
  });

  it("overwrites hash keys atomically inside a Redis transaction", async () => {
    const redis = new FakeRedis();

    const noTtl = await setKey({
      redis,
      key: "user:1",
      type: "hash",
      value: { name: "Ada", logins: 3 },
    });
    assert.deepEqual(noTtl, { key: "user:1", type: "hash", ok: true });

    const withTtl = await setKey({
      redis,
      key: "user:2",
      type: "hash",
      value: { role: "admin" },
      ttlSeconds: 120,
    });
    assert.deepEqual(withTtl, { key: "user:2", type: "hash", ok: true });

    const emptyWithTtl = await setKey({
      redis,
      key: "user:3",
      type: "hash",
      value: {},
      ttlSeconds: 120,
    });
    assert.deepEqual(emptyWithTtl, { key: "user:3", type: "hash", ok: true });

    assert.equal(redis.directCommands.length, 0);
    assert.equal(redis.transactions.length, 3);
    assert.equal(redis.transactions[0]?.execCalls, 1);
    assert.deepEqual(redis.transactions[0]?.commands, [
      ["del", "user:1"],
      ["hset", "user:1", { name: "Ada", logins: "3" }],
    ]);
    assert.equal(redis.transactions[1]?.execCalls, 1);
    assert.deepEqual(redis.transactions[1]?.commands, [
      ["del", "user:2"],
      ["hset", "user:2", { role: "admin" }],
      ["expire", "user:2", 120],
    ]);
    assert.equal(redis.transactions[2]?.execCalls, 1);
    assert.deepEqual(redis.transactions[2]?.commands, [["del", "user:3"]]);
  });

  it("overwrites list keys atomically inside a Redis transaction", async () => {
    const redis = new FakeRedis();

    await setKey({
      redis,
      key: "queue:1",
      type: "list",
      value: ["a", 2, { nested: true }],
    });
    await setKey({
      redis,
      key: "queue:2",
      type: "list",
      value: ["x"],
      ttlSeconds: 45,
    });
    await setKey({
      redis,
      key: "queue:3",
      type: "list",
      value: [],
      ttlSeconds: 45,
    });

    assert.equal(redis.directCommands.length, 0);
    assert.equal(redis.transactions.length, 3);
    assert.equal(redis.transactions[0]?.execCalls, 1);
    assert.deepEqual(redis.transactions[0]?.commands, [
      ["del", "queue:1"],
      ["rpush", "queue:1", "a", "2", '{"nested":true}'],
    ]);
    assert.equal(redis.transactions[1]?.execCalls, 1);
    assert.deepEqual(redis.transactions[1]?.commands, [
      ["del", "queue:2"],
      ["rpush", "queue:2", "x"],
      ["expire", "queue:2", 45],
    ]);
    assert.equal(redis.transactions[2]?.execCalls, 1);
    assert.deepEqual(redis.transactions[2]?.commands, [["del", "queue:3"]]);
  });

  it("overwrites set keys atomically inside a Redis transaction", async () => {
    const redis = new FakeRedis();

    await setKey({
      redis,
      key: "tags:1",
      type: "set",
      value: ["alpha", 7],
    });
    await setKey({
      redis,
      key: "tags:2",
      type: "set",
      value: ["beta"],
      ttlSeconds: 300,
    });
    await setKey({
      redis,
      key: "tags:3",
      type: "set",
      value: [],
      ttlSeconds: 300,
    });

    assert.equal(redis.directCommands.length, 0);
    assert.equal(redis.transactions.length, 3);
    assert.equal(redis.transactions[0]?.execCalls, 1);
    assert.deepEqual(redis.transactions[0]?.commands, [
      ["del", "tags:1"],
      ["sadd", "tags:1", "alpha", "7"],
    ]);
    assert.equal(redis.transactions[1]?.execCalls, 1);
    assert.deepEqual(redis.transactions[1]?.commands, [
      ["del", "tags:2"],
      ["sadd", "tags:2", "beta"],
      ["expire", "tags:2", 300],
    ]);
    assert.equal(redis.transactions[2]?.execCalls, 1);
    assert.deepEqual(redis.transactions[2]?.commands, [["del", "tags:3"]]);
  });

  it("overwrites zset keys atomically inside a Redis transaction", async () => {
    const redis = new FakeRedis();

    await setKey({
      redis,
      key: "scores:1",
      type: "zset",
      value: [
        { member: "alice", score: 10 },
        { member: "bob", score: 25.5 },
      ],
    });
    await setKey({
      redis,
      key: "scores:2",
      type: "zset",
      value: [{ member: "carol", score: 1 }],
      ttlSeconds: 90,
    });
    await setKey({
      redis,
      key: "scores:3",
      type: "zset",
      value: [],
      ttlSeconds: 90,
    });

    assert.equal(redis.directCommands.length, 0);
    assert.equal(redis.transactions.length, 3);
    assert.equal(redis.transactions[0]?.execCalls, 1);
    assert.deepEqual(redis.transactions[0]?.commands, [
      ["del", "scores:1"],
      ["zadd", "scores:1", 10, "alice", 25.5, "bob"],
    ]);
    assert.equal(redis.transactions[1]?.execCalls, 1);
    assert.deepEqual(redis.transactions[1]?.commands, [
      ["del", "scores:2"],
      ["zadd", "scores:2", 1, "carol"],
      ["expire", "scores:2", 90],
    ]);
    assert.equal(redis.transactions[2]?.execCalls, 1);
    assert.deepEqual(redis.transactions[2]?.commands, [["del", "scores:3"]]);
  });

  it("validates structured value shapes before opening a transaction", async () => {
    const redis = new FakeRedis();

    await assert.rejects(
      () => setKey({ redis, key: "h", type: "hash", value: ["not-object"] }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );
    await assert.rejects(
      () => setKey({ redis, key: "l", type: "list", value: { not: "array" } }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );
    await assert.rejects(
      () => setKey({ redis, key: "s", type: "set", value: "not-array" }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );
    await assert.rejects(
      () =>
        setKey({
          redis,
          key: "z",
          type: "zset",
          value: [{ member: "alice", score: "not-a-number" }],
        }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "BAD_REQUEST",
    );

    assert.equal(redis.transactions.length, 0);
  });

  it("propagates the first command error returned by transaction exec()", async () => {
    const oomError = new Error(
      "OOM command not allowed when used memory > 'maxmemory'",
    );
    const secondError = new Error("second failure");
    const redis = new FakeRedis({
      execImpl: async () => [
        [null, 1],
        [oomError, null],
        [secondError, null],
      ],
    });

    await assert.rejects(
      () =>
        setKey({
          redis,
          key: "user:1",
          type: "hash",
          value: { name: "Ada" },
          ttlSeconds: 60,
        }),
      (err: unknown) => err === oomError,
    );
  });

  it("throws a clean PluginError when transaction exec() returns null", async () => {
    const tx = new FakeTransaction({
      execImpl: async () => null,
    });
    tx.del("user:1");

    await assert.rejects(
      () => execTransaction(tx),
      (err: unknown) =>
        err instanceof PluginError &&
        err.code === "INTERNAL" &&
        err.message === "Redis transaction aborted",
    );

    const redis = new FakeRedis({
      execImpl: async () => null,
    });
    await assert.rejects(
      () =>
        setKey({
          redis,
          key: "scores:1",
          type: "zset",
          value: [{ member: "alice", score: 1 }],
        }),
      (err: unknown) =>
        err instanceof PluginError &&
        err.code === "INTERNAL" &&
        err.message === "Redis transaction aborted",
    );
  });
});
