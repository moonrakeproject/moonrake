import { notifyUnauthorized } from "./client";
import { ApiError, PluginUnavailableError } from "./errors";
import type { ErrorCode } from "./types";

export interface PluginActionStreamEvent {
  readonly event: string;
  readonly data?: unknown;
  readonly binaryBase64?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toErrorCode(value: unknown): ErrorCode {
  switch (value) {
    case "BAD_REQUEST":
    case "UNAUTHORIZED":
    case "FORBIDDEN":
    case "NOT_FOUND":
    case "CONFLICT":
    case "INTERNAL":
    case "PLUGIN_UNAVAILABLE":
      return value;
    default:
      return "INTERNAL";
  }
}

function actionUrl(
  project: string,
  env: string,
  component: string,
  plugin: string,
  action: string,
): string {
  return `/api/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/components/${encodeURIComponent(component)}/actions/${encodeURIComponent(plugin)}/${encodeURIComponent(action)}`;
}

function parseStructuredError(
  body: unknown,
  plugin: string,
  status: number,
  fallbackMessage: string,
): Error {
  const errObj =
    isRecord(body) && isRecord(body.error)
      ? body.error
      : isRecord(body)
        ? body
        : null;

  const code = errObj ? errObj.code : undefined;
  const message =
    errObj && typeof errObj.message === "string" && errObj.message
      ? errObj.message
      : fallbackMessage;
  const errPlugin =
    errObj && typeof errObj.plugin === "string" && errObj.plugin
      ? errObj.plugin
      : plugin;

  if (status === 503 || code === "PLUGIN_UNAVAILABLE") {
    return new PluginUnavailableError(errPlugin, message, status || 503);
  }
  return new ApiError(toErrorCode(code), message, status);
}

async function throwResponseError(
  res: Response,
  plugin: string,
): Promise<never> {
  if (res.status === 401) {
    notifyUnauthorized();
  }
  const fallback = res.statusText || `HTTP ${res.status}`;
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // non-JSON error body
  }
  throw parseStructuredError(body, plugin, res.status, fallback);
}

export async function invokeAction(
  project: string,
  env: string,
  component: string,
  plugin: string,
  action: string,
  payload?: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const res = await fetch(actionUrl(project, env, component, plugin, action), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload ?? {}),
    signal,
  });

  if (!res.ok) {
    await throwResponseError(res, plugin);
  }

  const body: unknown = await res.json();
  if (isRecord(body) && "result" in body) {
    return body.result;
  }
  return body;
}

function dispatchSSEBlock(
  block: string,
  plugin: string,
  onEvent: (ev: PluginActionStreamEvent) => void,
): void {
  let eventName = "message";
  const dataLines: string[] = [];

  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) continue;
    if (rawLine.startsWith("event:")) {
      eventName = rawLine.slice(6).trim() || "message";
    } else if (rawLine.startsWith("data:")) {
      const rest = rawLine.slice(5);
      dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
    }
  }

  if (dataLines.length === 0) return;

  const rawData = dataLines.join("\n");
  let parsed: unknown = rawData;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    // Keep plain string data if not valid JSON.
  }

  if (eventName === "error" && isRecord(parsed) && isRecord(parsed.error)) {
    throw parseStructuredError(parsed, plugin, 0, "Plugin stream error");
  }

  if (isRecord(parsed) && ("data" in parsed || "binaryBase64" in parsed)) {
    const binaryBase64 =
      typeof parsed.binaryBase64 === "string" ? parsed.binaryBase64 : undefined;
    onEvent({
      event: eventName,
      data: parsed.data,
      binaryBase64,
    });
    return;
  }

  onEvent({ event: eventName, data: parsed });
}

export async function streamAction(
  project: string,
  env: string,
  component: string,
  plugin: string,
  action: string,
  payload: unknown,
  signal: AbortSignal | undefined,
  onEvent: (ev: PluginActionStreamEvent) => void,
): Promise<void> {
  const res = await fetch(actionUrl(project, env, component, plugin, action), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(payload ?? {}),
    signal,
  });

  if (!res.ok) {
    await throwResponseError(res, plugin);
  }

  const contentType = res.headers.get("Content-Type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    const body: unknown = await res.json();
    const data = isRecord(body) && "result" in body ? body.result : body;
    onEvent({ event: "message", data });
    return;
  }

  const reader = res.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";
      for (const block of parts) {
        if (signal?.aborted) break;
        if (block.trim()) {
          dispatchSSEBlock(block, plugin, onEvent);
        }
      }
    }

    buffer += decoder.decode();
    if (!signal?.aborted && buffer.trim()) {
      dispatchSSEBlock(buffer, plugin, onEvent);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore cancel errors on closed streams
    }
  }
}

export function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
