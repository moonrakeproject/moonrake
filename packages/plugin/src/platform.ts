import { PluginError } from "./define.js";

export type PlatformJobPhase = "Pending" | "Running" | "Succeeded" | "Failed";

export interface PlatformPodSummary {
  readonly name: string;
  readonly phase: string;
  readonly ready: boolean;
  readonly restarts: number;
  readonly image: string;
  readonly startedAt?: string;
}

export interface PlatformComponentStatus {
  readonly revision: number;
  readonly image: string;
  readonly desiredReplicas: number;
  readonly readyReplicas: number;
  readonly availableReplicas: number;
  readonly updatedReplicas: number;
  readonly pods: readonly PlatformPodSummary[];
}

export interface PlatformRevisionSummary {
  readonly revision: number;
  readonly image: string;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface PlatformJobInfo {
  readonly name: string;
  readonly phase: PlatformJobPhase;
  readonly jobName?: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly active: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly message?: string;
}

export interface RunPlatformJobArgs {
  readonly name?: string;
  readonly image: string;
  readonly command?: readonly string[];
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly secretEnv?: Readonly<Record<string, string>>;
  readonly labels?: Readonly<Record<string, string>>;
  readonly ttlSecondsAfterFinished?: number;
}

export interface PluginPlatformClient {
  readonly component: {
    status(): Promise<PlatformComponentStatus>;
    revisions(): Promise<readonly PlatformRevisionSummary[]>;
    updateSettings(patch: Readonly<Record<string, unknown>>): Promise<void>;
    rollback(revision: number): Promise<PlatformRevisionSummary>;
  };
  readonly jobs: {
    run(args: RunPlatformJobArgs): Promise<PlatformJobInfo>;
    list(): Promise<readonly PlatformJobInfo[]>;
  };
}

export interface CreateHttpPlatformClientArgs {
  readonly baseUrl: string;
  readonly token: string;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

const DISABLED_MESSAGE = "Platform capability is not available for this plugin";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = obj[key];
  return typeof val === "string" ? val : undefined;
}

function readNumber(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function readBoolean(
  obj: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const val = obj[key];
  return typeof val === "boolean" ? val : undefined;
}

function readStringMap(
  obj: Record<string, unknown>,
  key: string,
): Readonly<Record<string, string>> {
  const raw = obj[key];
  if (!isRecord(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

function parseJobPhase(raw: unknown): PlatformJobPhase {
  switch (raw) {
    case "Pending":
    case "Running":
    case "Succeeded":
    case "Failed":
      return raw;
    default:
      return "Pending";
  }
}

function parsePodSummary(raw: unknown): PlatformPodSummary {
  if (!isRecord(raw)) {
    throw new PluginError("INTERNAL", "Invalid pod summary in platform status");
  }
  const startedAt = readString(raw, "startedAt");
  return {
    name: readString(raw, "name") ?? "",
    phase: readString(raw, "phase") ?? "",
    ready: readBoolean(raw, "ready") ?? false,
    restarts: readNumber(raw, "restarts") ?? 0,
    image: readString(raw, "image") ?? "",
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}

function parseComponentStatus(raw: unknown): PlatformComponentStatus {
  if (!isRecord(raw)) {
    throw new PluginError("INTERNAL", "Invalid platform component status");
  }
  const rawPods = raw.pods;
  const pods: PlatformPodSummary[] = Array.isArray(rawPods)
    ? rawPods.map((item) => parsePodSummary(item))
    : [];
  return {
    revision: readNumber(raw, "revision") ?? 0,
    image: readString(raw, "image") ?? "",
    desiredReplicas: readNumber(raw, "desiredReplicas") ?? 0,
    readyReplicas: readNumber(raw, "readyReplicas") ?? 0,
    availableReplicas: readNumber(raw, "availableReplicas") ?? 0,
    updatedReplicas: readNumber(raw, "updatedReplicas") ?? 0,
    pods,
  };
}

function parseRevisionSummary(raw: unknown): PlatformRevisionSummary {
  if (!isRecord(raw)) {
    throw new PluginError("INTERNAL", "Invalid platform revision summary");
  }
  const rawSettings = raw.settings;
  const settings: Record<string, unknown> = isRecord(rawSettings)
    ? { ...rawSettings }
    : {};
  return {
    revision: readNumber(raw, "revision") ?? 0,
    image: readString(raw, "image") ?? "",
    settings,
    createdAt: readString(raw, "createdAt") ?? "",
  };
}

function parseRevisionsList(raw: unknown): readonly PlatformRevisionSummary[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => parseRevisionSummary(item));
  }
  if (isRecord(raw)) {
    const items = raw.revisions ?? raw.items;
    if (Array.isArray(items)) {
      return items.map((item) => parseRevisionSummary(item));
    }
  }
  throw new PluginError("INTERNAL", "Invalid platform revisions response");
}

function parseJobInfo(raw: unknown): PlatformJobInfo {
  if (!isRecord(raw)) {
    throw new PluginError("INTERNAL", "Invalid platform job info");
  }
  const jobName = readString(raw, "jobName");
  const startedAt = readString(raw, "startedAt");
  const completedAt = readString(raw, "completedAt");
  const message = readString(raw, "message");
  return {
    name: readString(raw, "name") ?? "",
    phase: parseJobPhase(raw.phase),
    ...(jobName !== undefined ? { jobName } : {}),
    labels: readStringMap(raw, "labels"),
    createdAt: readString(raw, "createdAt") ?? "",
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    active: readNumber(raw, "active") ?? 0,
    succeeded: readNumber(raw, "succeeded") ?? 0,
    failed: readNumber(raw, "failed") ?? 0,
    ...(message !== undefined ? { message } : {}),
  };
}

function parseJobsList(raw: unknown): readonly PlatformJobInfo[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => parseJobInfo(item));
  }
  if (isRecord(raw)) {
    const items = raw.jobs ?? raw.items;
    if (Array.isArray(items)) {
      return items.map((item) => parseJobInfo(item));
    }
  }
  throw new PluginError("INTERNAL", "Invalid platform jobs response");
}

async function extractHttpErrorMessage(res: Response): Promise<string> {
  const fallback = `Platform API request failed with HTTP ${res.status}`;
  let text = "";
  try {
    text = (await res.text()).trim();
  } catch {
    return fallback;
  }
  if (text.length === 0) {
    return fallback;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) {
      if (isRecord(parsed.error)) {
        const nestedMsg = readString(parsed.error, "message")?.trim();
        if (nestedMsg && nestedMsg.length > 0) {
          return nestedMsg;
        }
      }
      const directMsg = readString(parsed, "message")?.trim();
      if (directMsg && directMsg.length > 0) {
        return directMsg;
      }
      const errorStr = readString(parsed, "error")?.trim();
      if (errorStr && errorStr.length > 0) {
        return errorStr;
      }
    }
  } catch {
    // Plain text error body.
  }
  return text;
}

export function createDisabledPlatformClient(): PluginPlatformClient {
  const deny = async (): Promise<never> => {
    throw new PluginError("FORBIDDEN", DISABLED_MESSAGE);
  };

  return {
    component: {
      status: deny,
      revisions: deny,
      updateSettings: deny,
      rollback: deny,
    },
    jobs: {
      run: deny,
      list: deny,
    },
  };
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end--;
  }
  return value.slice(0, end);
}

export function createHttpPlatformClient(
  args: CreateHttpPlatformClientArgs,
): PluginPlatformClient {
  const baseUrl = stripTrailingSlashes(args.baseUrl.trim());
  const token = args.token.trim();
  if (baseUrl.length === 0 || token.length === 0) {
    return createDisabledPlatformClient();
  }

  const fetchFn = args.fetchFn ?? fetch;

  const request = async (
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    };
    let encodedBody: string | undefined;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      encodedBody = JSON.stringify(body);
    }

    let res: Response;
    try {
      res = await fetchFn(`${baseUrl}${path}`, {
        method,
        headers,
        body: encodedBody,
        signal: args.signal,
      });
    } catch (err) {
      throw PluginError.fromError(
        err,
        `Platform API ${method} ${path} request failed`,
      );
    }

    if (!res.ok) {
      const message = await extractHttpErrorMessage(res);
      throw PluginError.fromHttpStatus(res.status, message);
    }

    if (res.status === 204) {
      return undefined;
    }

    const text = (await res.text()).trim();
    if (text.length === 0) {
      return undefined;
    }
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new PluginError(
        "INTERNAL",
        `Invalid JSON response from platform API ${method} ${path}`,
        { cause: err },
      );
    }
  };

  return {
    component: {
      async status(): Promise<PlatformComponentStatus> {
        const data = await request("GET", "/component/status");
        return parseComponentStatus(data);
      },
      async revisions(): Promise<readonly PlatformRevisionSummary[]> {
        const data = await request("GET", "/component/revisions");
        return parseRevisionsList(data);
      },
      async updateSettings(
        patch: Readonly<Record<string, unknown>>,
      ): Promise<void> {
        await request("PATCH", "/component/settings", patch);
      },
      async rollback(revision: number): Promise<PlatformRevisionSummary> {
        const data = await request("POST", "/component/rollback", { revision });
        return parseRevisionSummary(data);
      },
    },
    jobs: {
      async run(jobArgs: RunPlatformJobArgs): Promise<PlatformJobInfo> {
        const data = await request("POST", "/jobs", jobArgs);
        return parseJobInfo(data);
      },
      async list(): Promise<readonly PlatformJobInfo[]> {
        const data = await request("GET", "/jobs");
        return parseJobsList(data);
      },
    },
  };
}
