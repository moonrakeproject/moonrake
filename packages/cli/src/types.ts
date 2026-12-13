export type JsonObject = Record<string, unknown>;

export interface StoredAuth {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  user?: string;
}

export interface ServerConfig {
  url: string;
  auth?: StoredAuth;
}

export interface CliConfig {
  currentServer?: string;
  servers: Record<string, ServerConfig>;
}

export interface MeResponse {
  user: string;
  name?: string;
  email?: string;
  method: string;
  groups: string[];
  expiresAt?: string;
  capabilities?: Record<string, boolean>;
}

export interface TokenResponse {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  user?: string;
}

export interface CliStartResponse {
  verificationUrl?: string;
  authUrl?: string;
  userCode?: string;
  deviceCode?: string;
  redirectUri?: string;
  interval?: number;
}

export type PromptReader = (question: string) => Promise<string>;
export type BrowserOpener = (url: string) => Promise<void> | void;

export interface OutputStream {
  write(chunk: string): void;
}

export interface CliRuntime {
  stdout: OutputStream;
  stderr: OutputStream;
  prompt: PromptReader;
  openBrowser: BrowserOpener;
  env: Record<string, string | undefined>;
  cwd: string;
  fetchFn: typeof fetch;
  signal?: AbortSignal;
  loginTimeoutMs?: number;
  pollIntervalMs?: number;
  interactive?: boolean;
  color?: boolean;
}

export class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readString(obj: JsonObject, key: string): string | undefined {
  const value = obj[key];
  return typeof value === "string" ? value : undefined;
}

export function readBoolean(obj: JsonObject, key: string): boolean | undefined {
  const value = obj[key];
  return typeof value === "boolean" ? value : undefined;
}

export function readNumber(obj: JsonObject, key: string): number | undefined {
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function readStringArray(
  obj: JsonObject,
  key: string,
): string[] | undefined {
  const value = obj[key];
  if (!Array.isArray(value)) {
    return undefined;
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      result.push(item);
    }
  }
  return result;
}

export function isStringRecord(
  value: unknown,
): value is Record<string, string> {
  if (!isRecord(value)) {
    return false;
  }
  for (const item of Object.values(value)) {
    if (typeof item !== "string") {
      return false;
    }
  }
  return true;
}

export function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}
