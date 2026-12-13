import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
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

interface LoopbackHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

async function sendLoopbackRequest(args: {
  port: number;
  method?: string;
  path: string;
  hostHeader?: string;
}): Promise<LoopbackHttpResponse> {
  return await new Promise<LoopbackHttpResponse>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: args.port,
        method: args.method ?? "GET",
        path: args.path,
        headers: args.hostHeader ? { Host: args.hostHeader } : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function sendRawHttpRequest(args: {
  port: number;
  rawRequest: string;
}): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const socket = createConnection(
      { host: "127.0.0.1", port: args.port },
      () => {
        socket.write(args.rawRequest);
      },
    );
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    socket.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    socket.on("error", reject);
  });
}

describe("auth commands", () => {
  it("completes PKCE loopback login, validates S256 verifier, runs whoami and logout", async () => {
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

      sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
    });

    try {
      const loginRun = createCapturedRuntime({
        configDir: temp.dir,
        onOpenBrowser: async (authUrl) => {
          // Simulate browser visiting /api/auth/cli/start and following redirect to loopback callback.
          const resp = await fetch(authUrl, { redirect: "follow" });
          assert.equal(resp.status, 200);
          assert.equal(resp.headers.get("cache-control"), "no-store");
          assert.equal(resp.headers.get("referrer-policy"), "no-referrer");
          const html = await resp.text();
          assert.match(html, /Authenticated/i);
        },
      });

      const loginCode = await runCli({
        argv: ["auth", "login", "--url", server.url],
        runtime: loginRun.runtime,
      });
      assert.equal(loginCode, 0, loginRun.getStderr());
      assert.match(
        loginRun.getStdout(),
        /Logged in to .* as jane@example\.com/,
      );
      assert.equal(loginRun.openedUrls.length, 1);

      // Verify `moonrake auth whoami`
      const whoamiRun = createCapturedRuntime({ configDir: temp.dir });
      const whoamiCode = await runCli({
        argv: ["auth", "whoami"],
        runtime: whoamiRun.runtime,
      });
      assert.equal(whoamiCode, 0, whoamiRun.getStderr());
      const whoOut = whoamiRun.getStdout();
      assert.match(whoOut, /jane@example\.com \(Jane Doe\)/);
      assert.match(whoOut, /Method:\s+oidc/);
      assert.match(whoOut, /Groups:\s+platform, admins/);
      assert.match(whoOut, new RegExp(`Server:\\s+${server.url}`));

      // Logout clears credentials
      const logoutRun = createCapturedRuntime({ configDir: temp.dir });
      const logoutCode = await runCli({
        argv: ["auth", "logout"],
        runtime: logoutRun.runtime,
      });
      assert.equal(logoutCode, 0);
      assert.match(logoutRun.getStdout(), /Logged out from/);

      // Subsequent whoami fails cleanly
      const whoAfterRun = createCapturedRuntime({ configDir: temp.dir });
      const whoAfterCode = await runCli({
        argv: ["auth", "whoami"],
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
        argv: ["auth", "login", "--url", server.url],
        runtime: loginRun.runtime,
      });
      assert.equal(code, 1);
      assert.match(loginRun.getStderr(), /state mismatch/i);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it("hardens loopback callback against DNS rebinding, non-GET, malformed URLs, and wrong paths while allowing valid callback", async () => {
    const temp = createTempConfigDir();
    let capturedChallenge = "";
    const issuedCode = "auth-code-hardened-456";

    const server = await startMockServer((req, res) => {
      if (req.method === "POST" && req.pathname === "/api/auth/cli/token") {
        const body = isRecord(req.jsonBody) ? req.jsonBody : {};
        const code = readString(body, "code") ?? "";
        const verifier = readString(body, "verifier") ?? "";
        const expectedChallenge = createHash("sha256")
          .update(verifier)
          .digest("base64url");
        if (code !== issuedCode || expectedChallenge !== capturedChallenge) {
          sendJson(res, 400, {
            code: "BAD_REQUEST",
            message: "PKCE verification failed",
          });
          return;
        }
        sendJson(res, 200, {
          accessToken: "jwt-hardened-token",
          user: "hardened@example.com",
        });
        return;
      }
      sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
    });

    try {
      const loginRun = createCapturedRuntime({
        configDir: temp.dir,
        onOpenBrowser: async (authUrl) => {
          const parsed = new URL(authUrl);
          const port = Number(parsed.searchParams.get("port"));
          const state = parsed.searchParams.get("state") ?? "";
          capturedChallenge = parsed.searchParams.get("challenge") ?? "";
          const validCallbackPath = `/callback?code=${encodeURIComponent(issuedCode)}&state=${encodeURIComponent(state)}`;

          // DNS rebinding / wrong Host headers -> 403 with security headers
          for (const badHost of [
            `evil.com:${port}`,
            `localhost:${port}`,
            "127.0.0.1:9999",
          ]) {
            const resp = await sendLoopbackRequest({
              port,
              path: validCallbackPath,
              hostHeader: badHost,
            });
            assert.equal(resp.status, 403, `expected 403 for Host ${badHost}`);
            assert.equal(resp.headers["cache-control"], "no-store");
            assert.equal(resp.headers["referrer-policy"], "no-referrer");
          }

          // Missing Host header (HTTP/1.0) -> 403 with security headers
          const missingHostRaw = await sendRawHttpRequest({
            port,
            rawRequest: `GET ${validCallbackPath} HTTP/1.0\r\n\r\n`,
          });
          assert.match(missingHostRaw, /^HTTP\/1\.1 403 /);
          assert.match(missingHostRaw, /Cache-Control: no-store/i);
          assert.match(missingHostRaw, /Referrer-Policy: no-referrer/i);

          // Non-GET HTTP method -> 405 with security headers
          const postResp = await sendLoopbackRequest({
            port,
            method: "POST",
            path: validCallbackPath,
            hostHeader: `127.0.0.1:${port}`,
          });
          assert.equal(postResp.status, 405);
          assert.equal(postResp.headers["allow"], "GET");
          assert.equal(postResp.headers["cache-control"], "no-store");
          assert.equal(postResp.headers["referrer-policy"], "no-referrer");

          // Malformed req.url -> 400 with security headers (does not throw/crash)
          const malformedRaw = await sendRawHttpRequest({
            port,
            rawRequest: `GET http://127.0.0.1:99999/callback HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
          });
          assert.match(malformedRaw, /^HTTP\/1\.1 400 /);
          assert.match(malformedRaw, /Cache-Control: no-store/i);
          assert.match(malformedRaw, /Referrer-Policy: no-referrer/i);
          assert.match(malformedRaw, /Invalid request URL\./);

          // Wrong path -> 404 with security headers
          const notFoundResp = await sendLoopbackRequest({
            port,
            path: "/not-callback",
            hostHeader: `127.0.0.1:${port}`,
          });
          assert.equal(notFoundResp.status, 404);
          assert.equal(notFoundResp.headers["cache-control"], "no-store");
          assert.equal(notFoundResp.headers["referrer-policy"], "no-referrer");

          // Valid callback still succeeds after rejected probes
          const okResp = await sendLoopbackRequest({
            port,
            path: validCallbackPath,
            hostHeader: `127.0.0.1:${port}`,
          });
          assert.equal(okResp.status, 200);
          assert.equal(okResp.headers["cache-control"], "no-store");
          assert.equal(okResp.headers["referrer-policy"], "no-referrer");
          assert.match(okResp.body, /Authenticated/i);
        },
      });

      const code = await runCli({
        argv: ["auth", "login", "--url", server.url],
        runtime: loginRun.runtime,
      });
      assert.equal(code, 0, loginRun.getStderr());
      assert.match(
        loginRun.getStdout(),
        /Logged in to .* as hardened@example\.com/,
      );
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it("validates state before handling ?error= on loopback callback", async () => {
    const temp = createTempConfigDir();
    const server = await startMockServer((_req, res) => {
      sendJson(res, 200, {});
    });

    try {
      for (const badQuery of [
        "error=access_denied&error_description=spoofed",
        "error=access_denied&error_description=spoofed&state=short",
        "error=access_denied&error_description=spoofed&state=%E2%9C%93wrong-state-utf8",
      ]) {
        const loginRun = createCapturedRuntime({
          configDir: temp.dir,
          onOpenBrowser: async (authUrl) => {
            const parsed = new URL(authUrl);
            const port = parsed.searchParams.get("port");
            const resp = await fetch(
              `http://127.0.0.1:${port}/callback?${badQuery}`,
            );
            assert.equal(resp.status, 400);
            assert.equal(resp.headers.get("cache-control"), "no-store");
            assert.equal(resp.headers.get("referrer-policy"), "no-referrer");
            assert.equal(await resp.text(), "Invalid state parameter.");
          },
        });

        const code = await runCli({
          argv: ["auth", "login", "--url", server.url],
          runtime: loginRun.runtime,
        });
        assert.equal(code, 1);
        assert.match(loginRun.getStderr(), /state mismatch/i);
        assert.doesNotMatch(loginRun.getStderr(), /spoofed/i);
      }
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it("handles ?error= when OAuth state matches on loopback callback", async () => {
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
          const state = parsed.searchParams.get("state") ?? "";
          const resp = await fetch(
            `http://127.0.0.1:${port}/callback?error=access_denied&error_description=User+denied+access&state=${encodeURIComponent(state)}`,
          );
          assert.equal(resp.status, 400);
          assert.equal(resp.headers.get("cache-control"), "no-store");
          assert.equal(resp.headers.get("referrer-policy"), "no-referrer");
          assert.match(await resp.text(), /Login failed/i);
        },
      });

      const code = await runCli({
        argv: ["auth", "login", "--url", server.url],
        runtime: loginRun.runtime,
      });
      assert.equal(code, 1);
      assert.match(
        loginRun.getStderr(),
        /Authentication failed: User denied access/,
      );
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
        argv: ["auth", "login", "--url", server.url, "--no-browser"],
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
        argv: ["auth", "login", "--url", server.url, "--no-browser"],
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
