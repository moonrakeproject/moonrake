import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Command } from "commander";
import { ApiError, createClient } from "../client.ts";
import { configStore, normalizeServerUrl } from "../config.ts";
import { resolveClientContext } from "../context.ts";
import {
  CliError,
  type CliRuntime,
  type CliStartResponse,
  isRecord,
  type MeResponse,
  readNumber,
  readString,
  readStringArray,
  type StoredAuth,
  type TokenResponse,
} from "../types.ts";
import { type CliUi, cliUi } from "../ui.ts";

export interface AuthLoginArgs {
  runtime: CliRuntime;
  url?: string;
  noBrowser?: boolean;
}

export interface AuthLogoutArgs {
  runtime: CliRuntime;
  url?: string;
}

export interface AuthWhoamiArgs {
  runtime: CliRuntime;
  url?: string;
  json?: boolean;
}

export interface RegisterAuthCommandsArgs {
  program: Command;
  runtime: CliRuntime;
  getGlobalUrl: () => string | undefined;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
  state: string;
}

export function generatePkce(): PkcePair {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");
  return { verifier, challenge, state };
}

function parseTokenResponse(raw: unknown): TokenResponse {
  if (!isRecord(raw)) {
    throw new CliError("Invalid token response from server.");
  }
  const accessToken = readString(raw, "accessToken");
  if (!accessToken) {
    throw new CliError("Server token response is missing accessToken.");
  }
  const result: TokenResponse = { accessToken };
  const refreshToken = readString(raw, "refreshToken");
  if (refreshToken) {
    result.refreshToken = refreshToken;
  }
  const expiresAt = readString(raw, "expiresAt");
  if (expiresAt) {
    result.expiresAt = expiresAt;
  }
  const user = readString(raw, "user");
  if (user) {
    result.user = user;
  }
  return result;
}

function parseCliStartResponse(raw: unknown): CliStartResponse {
  if (!isRecord(raw)) {
    return {};
  }
  const res: CliStartResponse = {};
  const verificationUrl = readString(raw, "verificationUrl");
  if (verificationUrl) {
    res.verificationUrl = verificationUrl;
  }
  const authUrl = readString(raw, "authUrl");
  if (authUrl) {
    res.authUrl = authUrl;
  }
  const userCode = readString(raw, "userCode");
  if (userCode) {
    res.userCode = userCode;
  }
  const deviceCode = readString(raw, "deviceCode");
  if (deviceCode) {
    res.deviceCode = deviceCode;
  }
  const redirectUri = readString(raw, "redirectUri");
  if (redirectUri) {
    res.redirectUri = redirectUri;
  }
  const interval = readNumber(raw, "interval");
  if (interval !== undefined) {
    res.interval = interval;
  }
  return res;
}

function parseMeResponse(raw: unknown): MeResponse {
  if (!isRecord(raw)) {
    throw new CliError("Invalid /api/auth/me response from server.");
  }
  const user = readString(raw, "user") ?? "";
  const method = readString(raw, "method") ?? "";
  const groups = readStringArray(raw, "groups") ?? [];
  const res: MeResponse = { user, method, groups };
  const name = readString(raw, "name");
  if (name) {
    res.name = name;
  }
  const email = readString(raw, "email");
  if (email) {
    res.email = email;
  }
  const expiresAt = readString(raw, "expiresAt");
  if (expiresAt) {
    res.expiresAt = expiresAt;
  }
  return res;
}

interface LoopbackResult {
  code: string;
}

function timingSafeEqualString(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.byteLength !== bBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(aBuf, bBuf);
}

async function waitForLoopbackCallback(args: {
  expectedState: string;
  serverUrl: string;
  challenge: string;
  runtime: CliRuntime;
  ui: CliUi;
}): Promise<{ code: string; redirectUri: string }> {
  const timeoutMs = args.runtime.loginTimeoutMs ?? 5 * 60 * 1000;

  let resolveCallback: ((value: LoopbackResult) => void) | undefined;
  let rejectCallback: ((err: Error) => void) | undefined;
  const callbackPromise = new Promise<LoopbackResult>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  // Prevent unhandledRejection if the callback rejects before openBrowser resolves.
  callbackPromise.catch(() => {});

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");

    const bound = server.address();
    const expectedHost =
      bound && typeof bound !== "string" ? `127.0.0.1:${bound.port}` : "";
    const hostHeader = req.headers.host?.toLowerCase();
    if (
      !expectedHost ||
      (hostHeader !== expectedHost && hostHeader !== "127.0.0.1")
    ) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Forbidden");
      return;
    }

    if (req.method !== "GET") {
      res.statusCode = 405;
      res.setHeader("Allow", "GET");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Method not allowed");
      return;
    }

    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url ?? "/", `http://${expectedHost}`);
    } catch {
      res.statusCode = 400;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Invalid request URL.");
      return;
    }

    if (reqUrl.pathname !== "/callback") {
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Not found");
      return;
    }

    const state = reqUrl.searchParams.get("state");
    if (!state || !timingSafeEqualString(state, args.expectedState)) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Invalid state parameter.");
      rejectCallback?.(
        new CliError("Authentication failed: OAuth state mismatch."),
      );
      return;
    }

    const errorParam = reqUrl.searchParams.get("error");
    if (errorParam) {
      const description =
        reqUrl.searchParams.get("error_description") ?? errorParam;
      res.statusCode = 400;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(
        "<!doctype html><html><body><h1>Login failed</h1><p>You may close this window.</p></body></html>",
      );
      rejectCallback?.(new CliError(`Authentication failed: ${description}`));
      return;
    }

    const code = reqUrl.searchParams.get("code");
    if (!code) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Missing authorization code.");
      rejectCallback?.(
        new CliError("Authentication failed: missing authorization code."),
      );
      return;
    }

    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      "<!doctype html><html><body><h1>Authenticated</h1><p>You may close this window and return to the terminal.</p></body></html>",
    );
    resolveCallback?.({ code });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new CliError("Failed to bind local callback server.");
  }

  const port = addr.port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const authUrl = `${args.serverUrl}/api/auth/cli/start?port=${port}&state=${encodeURIComponent(args.expectedState)}&challenge=${encodeURIComponent(args.challenge)}`;

  args.ui.info(`Open this URL to sign in:\n  ${args.ui.pc.cyan(authUrl)}`);
  try {
    await args.runtime.openBrowser(authUrl);
  } catch {
    // URL is already printed so users can open it manually.
  }

  const waitSpinner = args.ui.spinner();
  waitSpinner.start("Waiting for browser authentication...");

  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = (): void => {
    rejectCallback?.(new CliError("Login cancelled."));
  };

  if (args.runtime.signal) {
    if (args.runtime.signal.aborted) {
      onAbort();
    } else {
      args.runtime.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  timer = setTimeout(() => {
    rejectCallback?.(
      new CliError("Login timed out waiting for browser callback."),
    );
  }, timeoutMs);

  try {
    const result = await callbackPromise;
    waitSpinner.stop("Browser authentication received");
    return { code: result.code, redirectUri };
  } catch (err) {
    waitSpinner.error("Browser authentication failed");
    throw err;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    args.runtime.signal?.removeEventListener("abort", onAbort);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new CliError("Login cancelled."));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new CliError("Login cancelled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function runNoBrowserLogin(args: {
  serverUrl: string;
  pkce: PkcePair;
  runtime: CliRuntime;
  ui: CliUi;
}): Promise<TokenResponse> {
  const client = createClient({
    serverUrl: args.serverUrl,
    fetchFn: args.runtime.fetchFn,
  });

  let startResp: CliStartResponse | undefined;
  try {
    const raw = await client.requestJson({
      method: "POST",
      path: "/api/auth/cli/start",
      body: {
        state: args.pkce.state,
        challenge: args.pkce.challenge,
      },
      skipAuth: true,
      signal: args.runtime.signal,
    });
    startResp = parseCliStartResponse(raw);
  } catch (err) {
    if (
      !(err instanceof ApiError) ||
      (err.status !== 404 && err.status !== 405)
    ) {
      throw err;
    }
  }

  const verificationUrl =
    startResp?.verificationUrl ??
    startResp?.authUrl ??
    `${args.serverUrl}/api/auth/cli/start?state=${encodeURIComponent(args.pkce.state)}&challenge=${encodeURIComponent(args.pkce.challenge)}`;

  if (startResp?.userCode) {
    args.ui.note(
      `URL:  ${args.ui.pc.cyan(verificationUrl)}\nVerification code: ${args.ui.pc.bold(startResp.userCode)}`,
      "Sign in",
    );
  } else {
    args.ui.info(
      `Open this URL to sign in:\n  ${args.ui.pc.cyan(verificationUrl)}`,
    );
  }

  if (startResp?.deviceCode) {
    const timeoutMs = args.runtime.loginTimeoutMs ?? 5 * 60 * 1000;
    const deadline = Date.now() + timeoutMs;
    let intervalMs =
      args.runtime.pollIntervalMs ??
      Math.max(100, (startResp.interval ?? 2) * 1000);

    const pollSpinner = args.ui.spinner();
    pollSpinner.start("Waiting for device authorization...");
    try {
      while (Date.now() < deadline) {
        await sleep(intervalMs, args.runtime.signal);
        try {
          const raw = await client.requestJson({
            method: "POST",
            path: "/api/auth/cli/token",
            body: {
              deviceCode: startResp.deviceCode,
              verifier: args.pkce.verifier,
            },
            skipAuth: true,
            signal: args.runtime.signal,
          });
          if (isRecord(raw) && readString(raw, "accessToken")) {
            pollSpinner.stop("Device authorized");
            return parseTokenResponse(raw);
          }
        } catch (err) {
          if (err instanceof ApiError) {
            const lowered = `${err.code} ${err.message}`.toLowerCase();
            if (
              lowered.includes("authorization_pending") ||
              err.status === 202
            ) {
              continue;
            }
            if (lowered.includes("slow_down")) {
              intervalMs += 1000;
              continue;
            }
          }
          throw err;
        }
      }
      throw new CliError("Login timed out waiting for device authorization.");
    } catch (err) {
      pollSpinner.error("Device authorization failed");
      throw err;
    }
  }

  const pasted = (
    await args.ui.text({
      message: "Enter authorization code:",
      validate: (value) =>
        !value || value.trim().length === 0
          ? "Authorization code cannot be empty."
          : undefined,
    })
  ).trim();
  if (pasted.length === 0) {
    throw new CliError("Authorization code cannot be empty.");
  }

  const rawToken = await client.requestJson({
    method: "POST",
    path: "/api/auth/cli/token",
    body: {
      code: pasted,
      verifier: args.pkce.verifier,
      ...(startResp?.redirectUri ? { redirectUri: startResp.redirectUri } : {}),
    },
    skipAuth: true,
    signal: args.runtime.signal,
  });
  return parseTokenResponse(rawToken);
}

async function login(args: AuthLoginArgs): Promise<number> {
  const ui = cliUi.create(args.runtime);
  const config = configStore.load({ env: args.runtime.env });
  const envUrl = args.runtime.env["MOONRAKE_URL"]?.trim();
  let rawUrl =
    args.url ??
    (envUrl && envUrl.length > 0 ? envUrl : undefined) ??
    config.currentServer;

  if (!rawUrl && ui.interactive) {
    ui.intro("moonrake auth login");
    rawUrl = (
      await ui.text({
        message: "Moonrake server URL",
        placeholder: "https://moonrake.example.com",
        validate: (value) => {
          if (!value || value.trim().length === 0) {
            return "Server URL is required.";
          }
          try {
            normalizeServerUrl(value);
            return undefined;
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        },
      })
    ).trim();
  } else {
    ui.intro("moonrake auth login");
  }

  if (!rawUrl) {
    throw new CliError(
      'Server URL is required. Pass "--url <url>" or set MOONRAKE_URL.',
    );
  }

  const serverUrl = normalizeServerUrl(rawUrl);
  const pkce = generatePkce();
  let tokenResp: TokenResponse;

  if (args.noBrowser) {
    tokenResp = await runNoBrowserLogin({
      serverUrl,
      pkce,
      runtime: args.runtime,
      ui,
    });
  } else {
    const callback = await waitForLoopbackCallback({
      expectedState: pkce.state,
      serverUrl,
      challenge: pkce.challenge,
      runtime: args.runtime,
      ui,
    });

    const tokenSpinner = ui.spinner();
    tokenSpinner.start("Exchanging authorization code...");
    try {
      const client = createClient({
        serverUrl,
        fetchFn: args.runtime.fetchFn,
      });
      const rawToken = await client.requestJson({
        method: "POST",
        path: "/api/auth/cli/token",
        body: {
          code: callback.code,
          verifier: pkce.verifier,
          redirectUri: callback.redirectUri,
        },
        skipAuth: true,
        signal: args.runtime.signal,
      });
      tokenResp = parseTokenResponse(rawToken);
      tokenSpinner.stop("Credentials saved");
    } catch (err) {
      tokenSpinner.error("Failed to exchange authorization code");
      throw err;
    }
  }

  const auth: StoredAuth = {
    accessToken: tokenResp.accessToken,
    ...(tokenResp.refreshToken ? { refreshToken: tokenResp.refreshToken } : {}),
    ...(tokenResp.expiresAt ? { expiresAt: tokenResp.expiresAt } : {}),
    ...(tokenResp.user ? { user: tokenResp.user } : {}),
  };

  const nextConfig = configStore.setServerAuth({
    config,
    serverUrl,
    auth,
  });
  configStore.save({ config: nextConfig, env: args.runtime.env });

  const who = auth.user ? ` as ${ui.pc.bold(auth.user)}` : "";
  ui.outro(`Logged in to ${ui.pc.cyan(serverUrl)}${who}`);
  return 0;
}

async function logout(args: AuthLogoutArgs): Promise<number> {
  const ui = cliUi.create(args.runtime);
  const config = configStore.load({ env: args.runtime.env });
  const result = configStore.clearServerAuth({
    config,
    serverUrl: args.url,
  });

  if (!result.clearedServer) {
    ui.info("Not currently logged in.");
    return 0;
  }

  configStore.save({ config: result.config, env: args.runtime.env });
  if (result.hadToken) {
    ui.success(`Logged out from ${ui.pc.cyan(result.clearedServer)}`);
  } else {
    ui.info(`No active credentials found for ${result.clearedServer}`);
  }
  return 0;
}

async function whoami(args: AuthWhoamiArgs): Promise<number> {
  const ui = cliUi.create(args.runtime);
  const ctx = resolveClientContext({
    runtime: args.runtime,
    serverUrl: args.url,
  });

  const raw = await ctx.client.requestJson({
    method: "GET",
    path: "/api/auth/me",
    signal: args.runtime.signal,
  });
  const me = parseMeResponse(raw);

  if (args.json) {
    args.runtime.stdout.write(
      `${JSON.stringify(
        {
          ...me,
          server: ctx.server.url,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  const userDisplay =
    me.name && me.name !== me.user ? `${me.user} (${me.name})` : me.user;
  const lines = [
    `${ui.pc.dim("User:")}        ${ui.pc.bold(userDisplay)}`,
    `${ui.pc.dim("Method:")}      ${me.method || "-"}`,
    `${ui.pc.dim("Groups:")}      ${me.groups.length > 0 ? me.groups.join(", ") : "(none)"}`,
    `${ui.pc.dim("Server:")}      ${ui.pc.cyan(ctx.server.url)}`,
  ];
  args.runtime.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

function register(args: RegisterAuthCommandsArgs): void {
  const auth = args.program
    .command("auth")
    .description("Authenticate with a Moonrake server");

  auth
    .command("login")
    .description("Authenticate via browser PKCE flow (or --no-browser)")
    .option("-u, --url <url>", "Moonrake server URL")
    .option(
      "--no-browser",
      "Use headless device/code flow instead of opening a browser",
    )
    .action(async (opts: { url?: string; browser?: boolean }) => {
      await login({
        runtime: args.runtime,
        url: opts.url ?? args.getGlobalUrl(),
        noBrowser: opts.browser === false,
      });
    });

  auth
    .command("logout")
    .description("Clear saved credentials for the active server")
    .option("-u, --url <url>", "Moonrake server URL")
    .action(async (opts: { url?: string }) => {
      await logout({
        runtime: args.runtime,
        url: opts.url ?? args.getGlobalUrl(),
      });
    });

  auth
    .command("whoami")
    .description("Display the authenticated user and active server")
    .option("-u, --url <url>", "Moonrake server URL")
    .option("--json", "Output raw JSON")
    .action(async (opts: { url?: string; json?: boolean }) => {
      await whoami({
        runtime: args.runtime,
        url: opts.url ?? args.getGlobalUrl(),
        json: opts.json === true,
      });
    });
}

export const authCommands = {
  register,
  login,
  logout,
  whoami,
};
