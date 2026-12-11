import { mkdtempSync, rmSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliRuntime } from "./types.ts";

export interface RecordedRequest {
  method: string;
  url: string;
  pathname: string;
  searchParams: URLSearchParams;
  headers: IncomingMessage["headers"];
  rawBody: string;
  jsonBody?: unknown;
}

export type MockRouteHandler = (
  req: RecordedRequest,
  res: ServerResponse,
  rawReq: IncomingMessage,
) => Promise<void> | void;

export interface MockServerHandle {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

export async function startMockServer(
  handler: MockRouteHandler,
): Promise<MockServerHandle> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let jsonBody: unknown;
    if (rawBody.trim().length > 0) {
      try {
        jsonBody = JSON.parse(rawBody);
      } catch {
        jsonBody = undefined;
      }
    }
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const recorded: RecordedRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      pathname: parsedUrl.pathname,
      searchParams: parsedUrl.searchParams,
      headers: req.headers,
      rawBody,
      jsonBody,
    };
    requests.push(recorded);
    try {
      await handler(recorded, res, req);
    } catch (err) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            code: "INTERNAL",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }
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
    throw new Error("Mock server failed to bind.");
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

export interface TempConfigDir {
  dir: string;
  cleanup: () => void;
}

export function createTempConfigDir(): TempConfigDir {
  const dir = mkdtempSync(join(tmpdir(), "moonrake-cli-test-"));
  return {
    dir,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface CapturedCliRuntime {
  runtime: Partial<CliRuntime>;
  getStdout: () => string;
  getStderr: () => string;
  prompts: string[];
  openedUrls: string[];
}

export function createCapturedRuntime(args: {
  configDir: string;
  cwd?: string;
  promptAnswers?: readonly string[];
  onOpenBrowser?: (url: string) => Promise<void> | void;
  signal?: AbortSignal;
  loginTimeoutMs?: number;
  pollIntervalMs?: number;
}): CapturedCliRuntime {
  let stdout = "";
  let stderr = "";
  const prompts: string[] = [];
  const openedUrls: string[] = [];
  const answers = [...(args.promptAnswers ?? [])];

  return {
    runtime: {
      stdout: {
        write(chunk: string) {
          stdout += chunk;
        },
      },
      stderr: {
        write(chunk: string) {
          stderr += chunk;
        },
      },
      prompt: async (question: string) => {
        prompts.push(question);
        return answers.shift() ?? "";
      },
      openBrowser: async (url: string) => {
        openedUrls.push(url);
        if (args.onOpenBrowser) {
          await args.onOpenBrowser(url);
        }
      },
      env: {
        MOONRAKE_CONFIG_DIR: args.configDir,
      },
      cwd: args.cwd ?? args.configDir,
      signal: args.signal,
      loginTimeoutMs: args.loginTimeoutMs ?? 5000,
      pollIntervalMs: args.pollIntervalMs ?? 20,
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
    prompts,
    openedUrls,
  };
}
