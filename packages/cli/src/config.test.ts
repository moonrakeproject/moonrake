import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ApiError, createClient } from "./client.ts";
import { configStore, normalizeServerUrl } from "./config.ts";
import {
  createTempConfigDir,
  sendJson,
  startMockServer,
} from "./test_helpers.ts";
import { CliError, isRecord, readString } from "./types.ts";

describe("normalizeServerUrl", () => {
  it("normalizes valid http and https URLs with optional ports, paths, and trailing slashes", () => {
    assert.equal(
      normalizeServerUrl("http://localhost:8080"),
      "http://localhost:8080",
    );
    assert.equal(
      normalizeServerUrl("http://localhost:8080/"),
      "http://localhost:8080",
    );
    assert.equal(
      normalizeServerUrl("https://moonrake.example.com"),
      "https://moonrake.example.com",
    );
    assert.equal(
      normalizeServerUrl("https://moonrake.example.com/"),
      "https://moonrake.example.com",
    );
    assert.equal(
      normalizeServerUrl("https://moonrake.example.com/subpath"),
      "https://moonrake.example.com/subpath",
    );
    assert.equal(
      normalizeServerUrl("  https://moonrake.example.com:8443/subpath/  "),
      "https://moonrake.example.com:8443/subpath",
    );
  });

  it("rejects empty, malformed, and non-http(s) URLs", () => {
    for (const bad of ["", "   ", "not-a-url", "ftp://moonrake.example.com"]) {
      assert.throws(
        () => normalizeServerUrl(bad),
        (err: unknown) => err instanceof CliError,
      );
    }
  });

  it("rejects URLs with embedded credentials without echoing secrets", () => {
    const cases = [
      "https://alice:s3cr3t@moonrake.example.com",
      "https://alice@moonrake.example.com",
      "https://:s3cr3t@moonrake.example.com",
      "https://alice:@moonrake.example.com",
      "https://alice:s3cr3t@moonrake.example.com/?a=1#frag",
    ];
    for (const url of cases) {
      assert.throws(
        () => normalizeServerUrl(url),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.match(err.message, /embedded username or password/i);
          assert.doesNotMatch(err.message, /alice|s3cr3t/);
          return true;
        },
      );
    }
  });

  it("rejects URLs with query strings or fragments including bare delimiters", () => {
    const cases = [
      "https://moonrake.example.com?a=1",
      "https://moonrake.example.com/?a=1&b=2",
      "https://moonrake.example.com?",
      "https://moonrake.example.com/?",
      "https://moonrake.example.com/subpath?a=1",
      "https://moonrake.example.com#section",
      "https://moonrake.example.com/#section",
      "https://moonrake.example.com#",
      "https://moonrake.example.com/#",
      "https://moonrake.example.com/subpath#frag",
      "https://moonrake.example.com/?a=1#frag",
      "https://moonrake.example.com/?#",
    ];
    for (const url of cases) {
      assert.throws(
        () => normalizeServerUrl(url),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.match(err.message, /query strings and fragments/i);
          return true;
        },
      );
    }
  });
});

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

      const savedPath = configStore.save({ config: withAuth, env });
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

      // Logout clears token while keeping server entry intact.
      const loggedOut = configStore.clearServerAuth({ config: loaded });
      assert.equal(loggedOut.hadToken, true);
      assert.equal(
        configStore.getActiveServer(loggedOut.config)?.auth,
        undefined,
      );
    } finally {
      temp.cleanup();
    }
  });

  it("updates currentServer by default and preserves it when setCurrent is false", () => {
    const primaryUrl = "https://primary.example.com";
    const secondaryUrl = "https://staging.example.com";

    // Default behavior (setCurrent omitted) updates currentServer.
    const withPrimary = configStore.setServerAuth({
      config: { servers: {} },
      serverUrl: `${primaryUrl}/`,
      auth: { accessToken: "primary-tok", user: "alice" },
    });
    assert.equal(withPrimary.currentServer, primaryUrl);
    assert.equal(
      withPrimary.servers[primaryUrl]?.auth?.accessToken,
      "primary-tok",
    );

    // setCurrent: false preserves existing currentServer while updating target auth.
    const withSecondaryPreserved = configStore.setServerAuth({
      config: withPrimary,
      serverUrl: `${secondaryUrl}/`,
      auth: { accessToken: "staging-tok-1", refreshToken: "staging-ref-1" },
      setCurrent: false,
    });
    assert.equal(withSecondaryPreserved.currentServer, primaryUrl);
    assert.equal(
      withSecondaryPreserved.servers[primaryUrl]?.auth?.accessToken,
      "primary-tok",
    );
    assert.equal(
      withSecondaryPreserved.servers[secondaryUrl]?.auth?.accessToken,
      "staging-tok-1",
    );
    assert.equal(
      withSecondaryPreserved.servers[secondaryUrl]?.auth?.refreshToken,
      "staging-ref-1",
    );

    // Explicit setCurrent: true switches currentServer.
    const switchedToSecondary = configStore.setServerAuth({
      config: withSecondaryPreserved,
      serverUrl: secondaryUrl,
      auth: { accessToken: "staging-tok-2" },
      setCurrent: true,
    });
    assert.equal(switchedToSecondary.currentServer, secondaryUrl);
    assert.equal(
      switchedToSecondary.servers[secondaryUrl]?.auth?.accessToken,
      "staging-tok-2",
    );

    // setCurrent: false leaves currentServer omitted when none was previously set.
    const withoutCurrent = configStore.setServerAuth({
      config: { servers: {} },
      serverUrl: secondaryUrl,
      auth: { accessToken: "staging-tok-3" },
      setCurrent: false,
    });
    assert.equal(withoutCurrent.currentServer, undefined);
    assert.equal("currentServer" in withoutCurrent, false);
    assert.equal(
      withoutCurrent.servers[secondaryUrl]?.auth?.accessToken,
      "staging-tok-3",
    );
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
