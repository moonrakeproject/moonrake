import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { runCli } from "../cli.ts";
import { configStore } from "../config.ts";
import {
  createCapturedRuntime,
  createTempConfigDir,
  sendJson,
  startMockServer,
} from "../test_helpers.ts";
import { isRecord, readString } from "../types.ts";

describe("auth commands", () => {
  it("completes PKCE loopback login, validates S256 verifier, runs use, whoami, and logout", async () => {
    const temp = createTempConfigDir();
    let capturedChallenge = "";
    let capturedState = "";
    let issuedCode = "";

    const server = await startMockServer((req, res) => {
      if (req.method === "GET" && req.pathname === "/api/auth/cli/start") {
        const port = req.searchParams.get("port");
        capturedState = req.searchParams.get("state") ?? "";
        capturedChallenge = req.searchParams.get("challenge") ?? "";
        issuedCode = "auth-code-pkce-123";
        res.statusCode = 302;
        res.setHeader(
          "Location",
          `http://127.0.0.1:${port}/callback?code=${encodeURIComponent(issuedCode)}&state=${encodeURIComponent(capturedState)}`,
        );
        res.end();
        return;
      }

      if (req.method === "POST" && req.pathname === "/api/auth/cli/token") {
        const body = isRecord(req.jsonBody) ? req.jsonBody : {};
        const code = readString(body, "code") ?? "";
        const verifier = readString(body, "verifier") ?? "";
        const redirectUri = readString(body, "redirectUri") ?? "";
        const expectedChallenge = createHash("sha256")
          .update(verifier)
          .digest("base64url");

        if (
          code !== issuedCode ||
          expectedChallenge !== capturedChallenge ||
          !redirectUri.startsWith("http://127.0.0.1:")
        ) {
          sendJson(res, 400, {
            code: "BAD_REQUEST",
            message: "PKCE verification failed",
          });
          return;
        }

        sendJson(res, 200, {
          accessToken: "jwt-access-token",
          refreshToken: "jwt-refresh-token",
          expiresAt: "2099-01-01T00:00:00Z",
          user: "jane@example.com",
        });
        return;
      }

      if (req.method === "GET" && req.pathname === "/api/auth/me") {
        if (req.headers.authorization !== "Bearer jwt-access-token") {
          sendJson(res, 401, { code: "UNAUTHORIZED", message: "unauthorized" });
          return;
        }
        sendJson(res, 200, {
          user: "jane@example.com",
          name: "Jane Doe",
          method: "oidc",
          groups: ["platform", "admins"],
        });
        return;
      }

      if (req.method === "GET" && req.pathname === "/api/projects/shop") {
        sendJson(res, 200, { name: "shop" });
        return;
      }

      if (
        req.method === "GET" &&
        req.pathname === "/api/projects/shop/environments/staging"
      ) {
        sendJson(res, 200, { name: "staging" });
        return;
      }

      sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
    });

    try {
      const loginRun = createCapturedRuntime({
        configDir: temp.dir,
        onOpenBrowser: async (authUrl) => {
          // Simulate browser visiting /api/auth/cli/start and following redirect to loopback callback.
          const resp = await fetch(authUrl, { redirect: "follow" });
          assert.equal(resp.status, 200);
          const html = await resp.text();
          assert.match(html, /Authenticated/i);
        },
      });

      const loginCode = await runCli({
        argv: ["login", "--url", server.url],
        runtime: loginRun.runtime,
      });
      assert.equal(loginCode, 0, loginRun.getStderr());
      assert.match(
        loginRun.getStdout(),
        /Logged in to .* as jane@example\.com/,
      );
      assert.equal(loginRun.openedUrls.length, 1);

      // Set context using `moonrake use shop staging`
      const useRun = createCapturedRuntime({ configDir: temp.dir });
      const useCode = await runCli({
        argv: ["use", "shop", "staging"],
        runtime: useRun.runtime,
      });
      assert.equal(useCode, 0, useRun.getStderr());
      assert.match(useRun.getStdout(), /project "shop", environment "staging"/);

      // Verify `moonrake whoami`
      const whoamiRun = createCapturedRuntime({ configDir: temp.dir });
      const whoamiCode = await runCli({
        argv: ["whoami"],
        runtime: whoamiRun.runtime,
      });
      assert.equal(whoamiCode, 0, whoamiRun.getStderr());
      const whoOut = whoamiRun.getStdout();
      assert.match(whoOut, /jane@example\.com \(Jane Doe\)/);
      assert.match(whoOut, /Method:\s+oidc/);
      assert.match(whoOut, /Groups:\s+platform, admins/);
      assert.match(whoOut, new RegExp(`Server:\\s+${server.url}`));
      assert.match(whoOut, /Project:\s+shop/);
      assert.match(whoOut, /Environment:\s+staging/);

      // Logout clears credentials
      const logoutRun = createCapturedRuntime({ configDir: temp.dir });
      const logoutCode = await runCli({
        argv: ["logout"],
        runtime: logoutRun.runtime,
      });
      assert.equal(logoutCode, 0);
      assert.match(logoutRun.getStdout(), /Logged out from/);

      // Subsequent whoami fails cleanly
      const whoAfterRun = createCapturedRuntime({ configDir: temp.dir });
      const whoAfterCode = await runCli({
        argv: ["whoami"],
        runtime: whoAfterRun.runtime,
      });
      assert.equal(whoAfterCode, 1);
      assert.match(whoAfterRun.getStderr(), /Not authenticated/);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it("rejects OAuth state mismatch during loopback login", async () => {
    const temp = createTempConfigDir();
    const server = await startMockServer((_req, res) => {
      sendJson(res, 200, {});
    });

    try {
      const loginRun = createCapturedRuntime({
        configDir: temp.dir,
        onOpenBrowser: async (authUrl) => {
          const parsed = new URL(authUrl);
          const port = parsed.searchParams.get("port");
          const resp = await fetch(
            `http://127.0.0.1:${port}/callback?code=abc&state=wrong-state`,
          );
          assert.equal(resp.status, 400);
        },
      });

      const code = await runCli({
        argv: ["login", "--url", server.url],
        runtime: loginRun.runtime,
      });
      assert.equal(code, 1);
      assert.match(loginRun.getStderr(), /state mismatch/i);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it("supports --no-browser login with pasted authorization code", async () => {
    const temp = createTempConfigDir();
    let expectedChallenge = "";

    const server = await startMockServer((req, res) => {
      if (req.method === "POST" && req.pathname === "/api/auth/cli/start") {
        const body = isRecord(req.jsonBody) ? req.jsonBody : {};
        expectedChallenge = readString(body, "challenge") ?? "";
        sendJson(res, 200, {
          verificationUrl: `${server.url}/device`,
          userCode: "ABCD-1234",
        });
        return;
      }

      if (req.method === "POST" && req.pathname === "/api/auth/cli/token") {
        const body = isRecord(req.jsonBody) ? req.jsonBody : {};
        const code = readString(body, "code") ?? "";
        const verifier = readString(body, "verifier") ?? "";
        const computed = createHash("sha256")
          .update(verifier)
          .digest("base64url");
        if (code === "pasted-code-77" && computed === expectedChallenge) {
          sendJson(res, 200, {
            accessToken: "manual-token",
            user: "bob",
          });
          return;
        }
        sendJson(res, 400, { code: "BAD_REQUEST", message: "invalid code" });
        return;
      }

      sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
    });

    try {
      const run = createCapturedRuntime({
        configDir: temp.dir,
        promptAnswers: ["pasted-code-77"],
      });
      const code = await runCli({
        argv: ["login", "--url", server.url, "--no-browser"],
        runtime: run.runtime,
      });
      assert.equal(code, 0, run.getStderr());
      assert.match(run.getStdout(), /ABCD-1234/);
      assert.match(run.getStdout(), /Logged in to .* as bob/);

      const saved = configStore.load({
        env: { MOONRAKE_CONFIG_DIR: temp.dir },
      });
      assert.equal(
        configStore.getActiveServer(saved)?.auth?.accessToken,
        "manual-token",
      );
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it("supports --no-browser device-code polling flow", async () => {
    const temp = createTempConfigDir();
    let pollCount = 0;

    const server = await startMockServer((req, res) => {
      if (req.method === "POST" && req.pathname === "/api/auth/cli/start") {
        sendJson(res, 200, {
          verificationUrl: `${server.url}/device`,
          userCode: "POLL-9999",
          deviceCode: "dev-code-1",
          interval: 0.01,
        });
        return;
      }

      if (req.method === "POST" && req.pathname === "/api/auth/cli/token") {
        pollCount += 1;
        if (pollCount < 2) {
          sendJson(res, 400, {
            code: "AUTHORIZATION_PENDING",
            message: "authorization_pending",
          });
          return;
        }
        sendJson(res, 200, {
          accessToken: "polled-token",
          user: "carol",
        });
        return;
      }

      sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
    });

    try {
      const run = createCapturedRuntime({
        configDir: temp.dir,
        pollIntervalMs: 10,
      });
      const code = await runCli({
        argv: ["login", "--url", server.url, "--no-browser"],
        runtime: run.runtime,
      });
      assert.equal(code, 0, run.getStderr());
      assert.equal(pollCount, 2);
      assert.match(run.getStdout(), /POLL-9999/);
      assert.match(run.getStdout(), /Logged in to .* as carol/);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });
});
