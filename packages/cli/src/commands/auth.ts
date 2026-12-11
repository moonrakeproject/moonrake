import { createHash, randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { parseCommandArgs } from "../args.ts";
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

export interface AuthCommandArgs {
  argv: readonly string[];
  runtime: CliRuntime;
  globalUrl?: string;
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

async function waitForLoopbackCallback(args: {
  expectedState: string;
  serverUrl: string;
  challenge: string;
  runtime: CliRuntime;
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
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/callback") {
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Not found");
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

    const state = reqUrl.searchParams.get("state");
    const code = reqUrl.searchParams.get("code");

    if (!state || state !== args.expectedState) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Invalid state parameter.");
      rejectCallback?.(
        new CliError("Authentication failed: OAuth state mismatch."),
      );
      return;
    }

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

  args.runtime.stdout.write(`Open this URL to sign in:\n  ${authUrl}\n`);
  try {
    await args.runtime.openBrowser(authUrl);
  } catch {
    // URL is already printed so users can open it manually.
  }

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
    return { code: result.code, redirectUri };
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

  args.runtime.stdout.write(
    `Open this URL to sign in:\n  ${verificationUrl}\n`,
  );
  if (startResp?.userCode) {
    args.runtime.stdout.write(`Verification code: ${startResp.userCode}\n`);
  }

  if (startResp?.deviceCode) {
    const timeoutMs = args.runtime.loginTimeoutMs ?? 5 * 60 * 1000;
    const deadline = Date.now() + timeoutMs;
    let intervalMs =
      args.runtime.pollIntervalMs ??
      Math.max(100, (startResp.interval ?? 2) * 1000);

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
          return parseTokenResponse(raw);
        }
      } catch (err) {
        if (err instanceof ApiError) {
          const lowered = `${err.code} ${err.message}`.toLowerCase();
          if (lowered.includes("authorization_pending") || err.status === 202) {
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
  }

  const pasted = (
    await args.runtime.prompt("Enter authorization code: ")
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

async function login(args: AuthCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      url: { kind: "string", short: "u" },
      "no-browser": { kind: "boolean" },
    },
  });

  if (parsed.positionals.length > 0) {
    throw new CliError(
      `Unexpected argument "${parsed.positionals[0]}". Usage: moonrake login [--url <url>] [--no-browser]`,
    );
  }

  const config = configStore.load({ env: args.runtime.env });
  const envUrl = args.runtime.env["MOONRAKE_URL"]?.trim();
  const rawUrl =
    parsed.strings["url"] ??
    args.globalUrl ??
    (envUrl && envUrl.length > 0 ? envUrl : undefined) ??
    config.currentServer;

  if (!rawUrl) {
    throw new CliError(
      'Server URL is required. Pass "--url <url>" or set MOONRAKE_URL.',
    );
  }

  const serverUrl = normalizeServerUrl(rawUrl);
  const pkce = generatePkce();
  let tokenResp: TokenResponse;

  if (parsed.booleans["no-browser"]) {
    tokenResp = await runNoBrowserLogin({
      serverUrl,
      pkce,
      runtime: args.runtime,
    });
  } else {
    const callback = await waitForLoopbackCallback({
      expectedState: pkce.state,
      serverUrl,
      challenge: pkce.challenge,
      runtime: args.runtime,
    });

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

  const who = auth.user ? ` as ${auth.user}` : "";
  args.runtime.stdout.write(`Logged in to ${serverUrl}${who}\n`);
  return 0;
}

async function logout(args: AuthCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      url: { kind: "string", short: "u" },
    },
  });

  if (parsed.positionals.length > 0) {
    throw new CliError(
      `Unexpected argument "${parsed.positionals[0]}". Usage: moonrake logout [--url <url>]`,
    );
  }

  const config = configStore.load({ env: args.runtime.env });
  const targetUrl = parsed.strings["url"] ?? args.globalUrl;
  const result = configStore.clearServerAuth({
    config,
    serverUrl: targetUrl,
  });

  if (!result.clearedServer) {
    args.runtime.stdout.write("Not currently logged in.\n");
    return 0;
  }

  configStore.save({ config: result.config, env: args.runtime.env });
  if (result.hadToken) {
    args.runtime.stdout.write(`Logged out from ${result.clearedServer}\n`);
  } else {
    args.runtime.stdout.write(
      `No active credentials found for ${result.clearedServer}\n`,
    );
  }
  return 0;
}

async function whoami(args: AuthCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      url: { kind: "string", short: "u" },
      json: { kind: "boolean" },
    },
  });

  if (parsed.positionals.length > 0) {
    throw new CliError(
      `Unexpected argument "${parsed.positionals[0]}". Usage: moonrake whoami [--json]`,
    );
  }

  const ctx = resolveClientContext({
    runtime: args.runtime,
    serverUrl: parsed.strings["url"] ?? args.globalUrl,
  });

  const raw = await ctx.client.requestJson({
    method: "GET",
    path: "/api/auth/me",
    signal: args.runtime.signal,
  });
  const me = parseMeResponse(raw);

  const project = ctx.server.context?.project;
  const environment = ctx.server.context?.environment;

  if (parsed.booleans["json"]) {
    args.runtime.stdout.write(
      `${JSON.stringify(
        {
          ...me,
          server: ctx.server.url,
          project: project ?? null,
          environment: environment ?? null,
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
    `User:        ${userDisplay}`,
    `Method:      ${me.method || "-"}`,
    `Groups:      ${me.groups.length > 0 ? me.groups.join(", ") : "(none)"}`,
    `Server:      ${ctx.server.url}`,
    `Project:     ${project ?? "(none)"}`,
    `Environment: ${environment ?? "(none)"}`,
  ];
  args.runtime.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function useContext(args: AuthCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      url: { kind: "string", short: "u" },
    },
  });

  const project = parsed.positionals[0]?.trim();
  const environment = parsed.positionals[1]?.trim();

  if (!project || parsed.positionals.length > 2) {
    throw new CliError("Usage: moonrake use <project> [environment]");
  }

  const config = configStore.load({ env: args.runtime.env });
  const envUrl = args.runtime.env["MOONRAKE_URL"]?.trim();
  const explicitUrl =
    parsed.strings["url"] ??
    args.globalUrl ??
    (envUrl && envUrl.length > 0 ? envUrl : undefined);
  const server = configStore.getActiveServer(config, explicitUrl);

  if (server?.auth?.accessToken) {
    const ctx = resolveClientContext({
      runtime: args.runtime,
      serverUrl: server.url,
    });
    await ctx.client.requestJson({
      method: "GET",
      path: `/api/projects/${encodeURIComponent(project)}`,
      signal: args.runtime.signal,
    });
    if (environment) {
      await ctx.client.requestJson({
        method: "GET",
        path: `/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(environment)}`,
        signal: args.runtime.signal,
      });
    }
  }

  const latest = configStore.load({ env: args.runtime.env });
  const updated = configStore.setContext({
    config: latest,
    serverUrl: server?.url,
    project,
    ...(environment !== undefined ? { environment } : {}),
  });
  configStore.save({ config: updated, env: args.runtime.env });

  if (environment) {
    args.runtime.stdout.write(
      `Active context set to project "${project}", environment "${environment}".\n`,
    );
  } else {
    args.runtime.stdout.write(`Active context set to project "${project}".\n`);
  }
  return 0;
}

export const authCommands = {
  login,
  logout,
  whoami,
  use: useContext,
};
