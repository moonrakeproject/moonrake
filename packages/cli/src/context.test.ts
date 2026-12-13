import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { configStore } from "./config.ts";
import { resolveClientContext } from "./context.ts";
import {
  createTempConfigDir,
  sendJson,
  startMockServer,
} from "./test_helpers.ts";
import { type CliRuntime, isRecord, readString } from "./types.ts";

function makeRuntime(env: Record<string, string | undefined>): CliRuntime {
  return {
    stdout: {
      write() {},
    },
    stderr: {
      write() {},
    },
    prompt: async () => "",
    openBrowser: async () => {},
    env,
    cwd: process.cwd(),
    fetchFn: fetch,
  };
}

function createRefreshingMockServer() {
  return startMockServer((req, res) => {
    if (req.method === "GET" && req.pathname === "/api/auth/me") {
      if (req.headers.authorization === "Bearer staging-expired") {
        sendJson(res, 401, {
          code: "UNAUTHORIZED",
          message: "token expired",
        });
        return;
      }
      if (req.headers.authorization === "Bearer staging-fresh") {
        sendJson(res, 200, {
          user: "staging-user",
          method: "oidc",
          groups: ["devs"],
        });
        return;
      }
      sendJson(res, 401, { code: "UNAUTHORIZED", message: "bad token" });
      return;
    }

    if (req.method === "POST" && req.pathname === "/api/auth/cli/refresh") {
      const body = isRecord(req.jsonBody) ? req.jsonBody : {};
      if (readString(body, "refreshToken") === "staging-refresh-1") {
        sendJson(res, 200, {
          accessToken: "staging-fresh",
          refreshToken: "staging-refresh-2",
          expiresAt: "2099-01-01T00:00:00Z",
          user: "staging-user",
        });
        return;
      }
      sendJson(res, 401, { code: "UNAUTHORIZED", message: "bad refresh" });
      return;
    }

    sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
  });
}

describe("resolveClientContext", () => {
  it("preserves currentServer when refreshing tokens for an explicit --url override", async () => {
    const temp = createTempConfigDir();
    const stagingServer = await createRefreshingMockServer();
    const primaryUrl = "https://primary.example.com";

    try {
      const env = { MOONRAKE_CONFIG_DIR: temp.dir };
      const withPrimary = configStore.setServerAuth({
        config: { servers: {} },
        serverUrl: primaryUrl,
        auth: {
          accessToken: "primary-access",
          refreshToken: "primary-refresh",
          user: "primary-user",
        },
      });
      const seeded = configStore.setServerAuth({
        config: withPrimary,
        serverUrl: stagingServer.url,
        auth: {
          accessToken: "staging-expired",
          refreshToken: "staging-refresh-1",
          user: "staging-user",
        },
        setCurrent: false,
      });
      configStore.save({ config: seeded, env });

      const ctx = resolveClientContext({
        runtime: makeRuntime(env),
        serverUrl: stagingServer.url,
      });

      const me = await ctx.client.requestJson({
        method: "GET",
        path: "/api/auth/me",
      });
      assert.ok(isRecord(me));
      assert.equal(readString(me, "user"), "staging-user");

      const persisted = configStore.load({ env });
      assert.equal(persisted.currentServer, primaryUrl);
      assert.equal(
        persisted.servers[primaryUrl]?.auth?.accessToken,
        "primary-access",
      );
      assert.equal(
        persisted.servers[stagingServer.url]?.auth?.accessToken,
        "staging-fresh",
      );
      assert.equal(
        persisted.servers[stagingServer.url]?.auth?.refreshToken,
        "staging-refresh-2",
      );
    } finally {
      await stagingServer.close();
      temp.cleanup();
    }
  });

  it("preserves currentServer when refreshing tokens via MOONRAKE_URL override", async () => {
    const temp = createTempConfigDir();
    const stagingServer = await createRefreshingMockServer();
    const primaryUrl = "https://primary.example.com";

    try {
      const env = {
        MOONRAKE_CONFIG_DIR: temp.dir,
        MOONRAKE_URL: stagingServer.url,
      };
      const withPrimary = configStore.setServerAuth({
        config: { servers: {} },
        serverUrl: primaryUrl,
        auth: {
          accessToken: "primary-access",
          refreshToken: "primary-refresh",
          user: "primary-user",
        },
      });
      const seeded = configStore.setServerAuth({
        config: withPrimary,
        serverUrl: stagingServer.url,
        auth: {
          accessToken: "staging-expired",
          refreshToken: "staging-refresh-1",
          user: "staging-user",
        },
        setCurrent: false,
      });
      configStore.save({ config: seeded, env });

      const ctx = resolveClientContext({
        runtime: makeRuntime(env),
      });

      const me = await ctx.client.requestJson({
        method: "GET",
        path: "/api/auth/me",
      });
      assert.ok(isRecord(me));
      assert.equal(readString(me, "user"), "staging-user");

      const persisted = configStore.load({ env });
      assert.equal(persisted.currentServer, primaryUrl);
      assert.equal(
        persisted.servers[stagingServer.url]?.auth?.accessToken,
        "staging-fresh",
      );
      assert.equal(
        persisted.servers[stagingServer.url]?.auth?.refreshToken,
        "staging-refresh-2",
      );
    } finally {
      await stagingServer.close();
      temp.cleanup();
    }
  });

  it("keeps currentServer unset when refreshing an overridden URL with no currentServer", async () => {
    const temp = createTempConfigDir();
    const stagingServer = await createRefreshingMockServer();

    try {
      const env = { MOONRAKE_CONFIG_DIR: temp.dir };
      const seeded = configStore.setServerAuth({
        config: { servers: {} },
        serverUrl: stagingServer.url,
        auth: {
          accessToken: "staging-expired",
          refreshToken: "staging-refresh-1",
          user: "staging-user",
        },
        setCurrent: false,
      });
      configStore.save({ config: seeded, env });

      const ctx = resolveClientContext({
        runtime: makeRuntime(env),
        serverUrl: stagingServer.url,
      });

      const me = await ctx.client.requestJson({
        method: "GET",
        path: "/api/auth/me",
      });
      assert.ok(isRecord(me));
      assert.equal(readString(me, "user"), "staging-user");

      const persisted = configStore.load({ env });
      assert.equal(persisted.currentServer, undefined);
      assert.equal("currentServer" in persisted, false);
      assert.equal(
        persisted.servers[stagingServer.url]?.auth?.accessToken,
        "staging-fresh",
      );
    } finally {
      await stagingServer.close();
      temp.cleanup();
    }
  });
});
