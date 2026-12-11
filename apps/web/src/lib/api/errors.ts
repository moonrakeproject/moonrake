import type { ErrorCode } from "./types";

export class ApiError extends Error {
  code: ErrorCode;
  status: number;

  constructor(code: ErrorCode, message: string, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
    this.name = "ApiError";
  }
}

export class PluginUnavailableError extends Error {
  readonly code = "PLUGIN_UNAVAILABLE" as const;
  readonly plugin: string;
  readonly status: number;

  constructor(plugin: string, message: string, status = 503) {
    super(message);
    this.plugin = plugin;
    this.status = status;
    this.name = "PluginUnavailableError";
  }
}
