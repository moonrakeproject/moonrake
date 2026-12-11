import { normalizeServerUrl } from "./config.ts";
import {
  isRecord,
  readString,
  type SseEvent,
  type StoredAuth,
} from "./types.ts";

export interface ApiErrorArgs {
  status: number;
  code: string;
  message: string;
  details?: unknown;
  body?: unknown;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly body?: unknown;

  constructor(args: ApiErrorArgs) {
    super(args.message);
    this.name = "ApiError";
    this.status = args.status;
    this.code = args.code;
    this.details = args.details;
    this.body = args.body;
  }
}

export interface CreateClientArgs {
  serverUrl: string;
  auth?: StoredAuth;
  fetchFn?: typeof fetch;
  onTokenRefresh?: (auth: StoredAuth) => Promise<void> | void;
}

export interface RequestArgs {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  accept?: string;
  signal?: AbortSignal;
  skipAuth?: boolean;
}

export type StreamOrUnaryResult =
  | { kind: "sse"; stream: AsyncGenerator<SseEvent, void, void> }
  | { kind: "json"; data: unknown }
  | { kind: "text"; text: string }
  | { kind: "empty" };

function buildUrl(
  baseUrl: string,
  path: string,
  query?: Record<string, string | undefined>,
): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${baseUrl}${normalizedPath}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value.length > 0) {
        url.searchParams.set(key, value);
      }
    }
  }
  return url.toString();
}

async function parseApiError(response: Response): Promise<ApiError> {
  const rawText = await response.text().catch(() => "");
  let parsed: unknown;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = undefined;
    }
  }

  let code = `HTTP_${response.status}`;
  let message =
    response.statusText.length > 0
      ? `Request failed with status ${response.status} (${response.statusText})`
      : `Request failed with status ${response.status}`;
  let details: unknown;

  if (isRecord(parsed)) {
    const nestedError = parsed["error"];
    if (isRecord(nestedError)) {
      code = readString(nestedError, "code") ?? code;
      message = readString(nestedError, "message") ?? message;
      details = nestedError["details"] ?? parsed["dependents"];
    } else {
      code = readString(parsed, "code") ?? code;
      message = readString(parsed, "message") ?? message;
      details = parsed["details"];
    }
  } else if (rawText.trim().length > 0) {
    message = rawText.trim();
  }

  return new ApiError({
    status: response.status,
    code,
    message,
    details,
    body: parsed ?? rawText,
  });
}

function parseRefreshedAuth(
  payload: unknown,
  fallbackRefreshToken?: string,
  fallbackUser?: string,
): StoredAuth | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const accessToken = readString(payload, "accessToken");
  if (!accessToken) {
    return undefined;
  }
  const auth: StoredAuth = { accessToken };
  const refreshToken =
    readString(payload, "refreshToken") ?? fallbackRefreshToken;
  if (refreshToken) {
    auth.refreshToken = refreshToken;
  }
  const expiresAt = readString(payload, "expiresAt");
  if (expiresAt) {
    auth.expiresAt = expiresAt;
  }
  const user = readString(payload, "user") ?? fallbackUser;
  if (user) {
    auth.user = user;
  }
  return auth;
}

export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseEvent, void, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName: string | undefined;
  let eventId: string | undefined;
  let dataLines: string[] = [];

  const flushEvent = (): SseEvent | undefined => {
    if (dataLines.length === 0) {
      eventName = undefined;
      eventId = undefined;
      return undefined;
    }
    const event: SseEvent = {
      data: dataLines.join("\n"),
    };
    if (eventName !== undefined) {
      event.event = eventName;
    }
    if (eventId !== undefined) {
      event.id = eventId;
    }
    eventName = undefined;
    eventId = undefined;
    dataLines = [];
    return event;
  };

  const processLine = (rawLine: string): SseEvent | undefined => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      return flushEvent();
    }
    if (line.startsWith(":")) {
      return undefined;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }

    switch (field) {
      case "data":
        dataLines.push(value);
        break;
      case "event":
        eventName = value;
        break;
      case "id":
        eventId = value;
        break;
      default:
        break;
    }
    return undefined;
  };

  try {
    while (true) {
      if (signal?.aborted) {
        break;
      }
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const ready = processLine(line);
        if (ready !== undefined) {
          yield ready;
        }
        newlineIdx = buffer.indexOf("\n");
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      const ready = processLine(buffer);
      if (ready !== undefined) {
        yield ready;
      }
    }
    const trailing = flushEvent();
    if (trailing !== undefined) {
      yield trailing;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors when stream already ended or aborted.
    }
    reader.releaseLock();
  }
}

export class MoonrakeClient {
  readonly serverUrl: string;
  private auth?: StoredAuth;
  private readonly fetchFn: typeof fetch;
  private readonly onTokenRefresh?: (auth: StoredAuth) => Promise<void> | void;
  private refreshPromise?: Promise<boolean>;

  constructor(args: CreateClientArgs) {
    this.serverUrl = normalizeServerUrl(args.serverUrl);
    this.auth = args.auth ? { ...args.auth } : undefined;
    this.fetchFn = args.fetchFn ?? fetch;
    this.onTokenRefresh = args.onTokenRefresh;
  }

  getAuth(): StoredAuth | undefined {
    return this.auth ? { ...this.auth } : undefined;
  }

  private async tryRefreshToken(signal?: AbortSignal): Promise<boolean> {
    const refreshToken = this.auth?.refreshToken;
    if (!refreshToken) {
      return false;
    }
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    const runRefresh = async (): Promise<boolean> => {
      try {
        const response = await this.fetchFn(
          buildUrl(this.serverUrl, "/api/auth/cli/refresh"),
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({ refreshToken }),
            signal,
          },
        );
        if (!response.ok) {
          return false;
        }
        const payload: unknown = await response.json();
        const refreshed = parseRefreshedAuth(
          payload,
          refreshToken,
          this.auth?.user,
        );
        if (!refreshed) {
          return false;
        }
        this.auth = refreshed;
        if (this.onTokenRefresh) {
          await this.onTokenRefresh(refreshed);
        }
        return true;
      } catch {
        return false;
      }
    };

    this.refreshPromise = runRefresh();
    try {
      return await this.refreshPromise;
    } finally {
      this.refreshPromise = undefined;
    }
  }

  private isTokenExpired(): boolean {
    const expiresAt = this.auth?.expiresAt;
    if (!expiresAt) {
      return false;
    }
    const expiresMs = Date.parse(expiresAt);
    if (Number.isNaN(expiresMs)) {
      return false;
    }
    return expiresMs <= Date.now() + 15_000;
  }

  private async execute(
    args: RequestArgs,
    allowRefresh: boolean,
  ): Promise<Response> {
    if (
      allowRefresh &&
      !args.skipAuth &&
      this.auth?.refreshToken &&
      this.isTokenExpired()
    ) {
      await this.tryRefreshToken(args.signal);
    }

    const headers: Record<string, string> = {
      Accept: args.accept ?? "application/json",
      ...args.headers,
    };

    if (!args.skipAuth && this.auth?.accessToken) {
      headers["Authorization"] = `Bearer ${this.auth.accessToken}`;
    }

    let encodedBody: string | undefined;
    if (args.body !== undefined) {
      headers["Content-Type"] = "application/json";
      encodedBody = JSON.stringify(args.body);
    }

    const url = buildUrl(this.serverUrl, args.path, args.query);
    const response = await this.fetchFn(url, {
      method: args.method,
      headers,
      body: encodedBody,
      signal: args.signal,
    });

    if (
      response.status === 401 &&
      allowRefresh &&
      !args.skipAuth &&
      this.auth?.refreshToken
    ) {
      const refreshed = await this.tryRefreshToken(args.signal);
      if (refreshed) {
        return this.execute(args, false);
      }
    }

    return response;
  }

  async requestJson(args: RequestArgs): Promise<unknown> {
    const response = await this.execute(args, true);
    if (!response.ok) {
      throw await parseApiError(response);
    }
    if (response.status === 204) {
      return undefined;
    }
    const text = await response.text();
    if (text.trim().length === 0) {
      return undefined;
    }
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async requestStream(args: RequestArgs): Promise<StreamOrUnaryResult> {
    const response = await this.execute(
      {
        ...args,
        accept: args.accept ?? "text/event-stream, application/json",
      },
      true,
    );
    if (!response.ok) {
      throw await parseApiError(response);
    }
    if (response.status === 204) {
      return { kind: "empty" };
    }

    const contentType = (
      response.headers.get("content-type") ?? ""
    ).toLowerCase();
    if (contentType.includes("text/event-stream")) {
      if (!response.body) {
        return { kind: "empty" };
      }
      return {
        kind: "sse",
        stream: parseSseStream(response.body, args.signal),
      };
    }

    const text = await response.text();
    if (text.trim().length === 0) {
      return { kind: "empty" };
    }
    if (contentType.includes("application/json")) {
      return { kind: "json", data: JSON.parse(text) };
    }
    try {
      return { kind: "json", data: JSON.parse(text) };
    } catch {
      return { kind: "text", text };
    }
  }
}

export function createClient(args: CreateClientArgs): MoonrakeClient {
  return new MoonrakeClient(args);
}
