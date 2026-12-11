import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ApiError, createClient } from "./client.ts";
import { configStore } from "./config.ts";
import {
  createTempConfigDir,
  sendJson,
  startMockServer,
} from "./test_helpers.ts";
import { isRecord, readString } from "./types.ts";

describe("configStore", () => {
  it("resolves config path respecting MOONRAKE_CONFIG_DIR and XDG_CONFIG_HOME", () => {
    const fromMoonrake = configStore.resolvePath({
      env: {
        MOONRAKE_CONFIG_DIR: "/custom/moonrake",
        XDG_CONFIG_HOME: "/ignored/xdg",
      },
    });
    assert.equal(fromMoonrake, join("/custom/moonrake", "config.json"));

    const fromXdg = configStore.resolvePath({
      env: {
        XDG_CONFIG_HOME: "/custom/xdg",
      },
    });
    assert.equal(fromXdg, join("/custom/xdg", "moonrake", "config.json"));
  });

  it("saves and loads config atomically without leaving temp files", () => {
    const temp = createTempConfigDir();
    try {
      const env = { MOONRAKE_CONFIG_DIR: temp.dir };
      const initial = configStore.load({ env });
      assert.deepEqual(initial, { servers: {} });

      const withAuth = configStore.setServerAuth({
        config: initial,
        serverUrl: "https://moonrake.example.com/",
        auth: {
          accessToken: "tok_123",
          refreshToken: "ref_456",
          expiresAt: "2099-01-01T00:00:00Z",
          user: "alice",
        },
      });
      const withContext = configStore.setContext({
        config: withAuth,
        project: "acme",
        environment: "production",
      });

      const savedPath = configStore.save({ config: withContext, env });
      assert.equal(savedPath, join(temp.dir, "config.json"));

      const files = readdirSync(temp.dir);
      assert.deepEqual(files, ["config.json"]);

      if (process.platform !== "win32") {
        const mode = statSync(savedPath).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      const loaded = configStore.load({ env });
      assert.equal(loaded.currentServer, "https://moonrake.example.com");
      const active = configStore.getActiveServer(loaded);
      assert.equal(active?.auth?.accessToken, "tok_123");
      assert.equal(active?.auth?.refreshToken, "ref_456");
      assert.equal(active?.context?.project, "acme");
      assert.equal(active?.context?.environment, "production");

      // Switching to a different project without specifying environment clears stale environment.
      const switched = configStore.setContext({
        config: loaded,
        project: "billing",
      });
      assert.equal(
        configStore.getActiveServer(switched)?.context?.project,
        "billing",
      );
      assert.equal(
        configStore.getActiveServer(switched)?.context?.environment,
        undefined,
      );

      // Logout clears token while keeping server/context intact.
      const loggedOut = configStore.clearServerAuth({ config: switched });
      assert.equal(loggedOut.hadToken, true);
      assert.equal(
        configStore.getActiveServer(loggedOut.config)?.auth,
        undefined,
      );
      assert.equal(
        configStore.getActiveServer(loggedOut.config)?.context?.project,
        "billing",
      );
    } finally {
      temp.cleanup();
    }
  });
});

describe("MoonrakeClient", () => {
  it("refreshes access token automatically on 401 and persists updated credentials", async () => {
    const temp = createTempConfigDir();
    const server = await startMockServer((req, res) => {
      if (req.method === "GET" && req.pathname === "/api/auth/me") {
        if (req.headers.authorization === "Bearer expired-token") {
          sendJson(res, 401, {
            code: "UNAUTHORIZED",
            message: "token expired",
          });
          return;
        }
        if (req.headers.authorization === "Bearer fresh-token") {
          sendJson(res, 200, {
            user: "alice",
            method: "oidc",
            groups: ["admins"],
          });
          return;
        }
        sendJson(res, 401, { code: "UNAUTHORIZED", message: "bad token" });
        return;
      }

      if (req.method === "POST" && req.pathname === "/api/auth/cli/refresh") {
        const body = isRecord(req.jsonBody) ? req.jsonBody : {};
        if (readString(body, "refreshToken") === "refresh-1") {
          sendJson(res, 200, {
            accessToken: "fresh-token",
            refreshToken: "refresh-2",
            expiresAt: "2099-01-01T00:00:00Z",
            user: "alice",
          });
          return;
        }
        sendJson(res, 401, { code: "UNAUTHORIZED", message: "bad refresh" });
        return;
      }

      sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
    });

    try {
      const env = { MOONRAKE_CONFIG_DIR: temp.dir };
      const saved = configStore.setServerAuth({
        config: { servers: {} },
        serverUrl: server.url,
        auth: {
          accessToken: "expired-token",
          refreshToken: "refresh-1",
          user: "alice",
        },
      });
      configStore.save({ config: saved, env });

      let callbackCalls = 0;
      const client = createClient({
        serverUrl: server.url,
        auth: configStore.getActiveServer(saved)?.auth,
        onTokenRefresh: (auth) => {
          callbackCalls += 1;
          const next = configStore.setServerAuth({
            config: configStore.load({ env }),
            serverUrl: server.url,
            auth,
          });
          configStore.save({ config: next, env });
        },
      });

      const me = await client.requestJson({
        method: "GET",
        path: "/api/auth/me",
      });
      assert.ok(isRecord(me));
      assert.equal(readString(me, "user"), "alice");
      assert.equal(callbackCalls, 1);

      const persisted = configStore.load({ env });
      const active = configStore.getActiveServer(persisted);
      assert.equal(active?.auth?.accessToken, "fresh-token");
      assert.equal(active?.auth?.refreshToken, "refresh-2");
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it("throws structured ApiError on error responses", async () => {
    const server = await startMockServer((_req, res) => {
      sendJson(res, 403, {
        code: "FORBIDDEN",
        message: "you need permission to list plugins",
      });
    });
    try {
      const client = createClient({
        serverUrl: server.url,
        auth: { accessToken: "tok" },
      });
      await assert.rejects(
        () => client.requestJson({ method: "GET", path: "/api/plugins" }),
        (err: unknown) => {
          assert.ok(err instanceof ApiError);
          assert.equal(err.status, 403);
          assert.equal(err.code, "FORBIDDEN");
          assert.equal(err.message, "you need permission to list plugins");
          return true;
        },
      );
    } finally {
      await server.close();
    }
  });
});
