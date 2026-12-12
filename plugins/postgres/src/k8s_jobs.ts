import { existsSync, readFileSync } from "node:fs";

const DEFAULT_SA_TOKEN_PATH =
  "/var/run/secrets/kubernetes.io/serviceaccount/token";

export type BackupFormat = "custom" | "plain";

export type BackupJobStatus = "pending" | "running" | "succeeded" | "failed";

export interface BackupJobInfo {
  readonly jobName: string;
  readonly namespace: string;
  readonly status: BackupJobStatus;
  readonly format: BackupFormat;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly active: number;
  readonly succeeded: number;
  readonly failed: number;
}

export interface CreateBackupJobArgs {
  readonly namespace: string;
  readonly component: string;
  readonly pgVersion: string;
  readonly format: BackupFormat;
  readonly label?: string;
  readonly signal?: AbortSignal;
}

export interface ListBackupJobsArgs {
  readonly namespace: string;
  readonly component: string;
  readonly signal?: AbortSignal;
}

export interface K8sJobsClient {
  readonly createBackupJob: (
    args: CreateBackupJobArgs,
  ) => Promise<BackupJobInfo>;
  readonly listBackupJobs: (
    args: ListBackupJobsArgs,
  ) => Promise<readonly BackupJobInfo[]>;
}

export interface CreateK8sJobsClientArgs {
  readonly apiServerUrl?: string;
  readonly token?: string;
  readonly tokenPath?: string;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => Date;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  return typeof value === "string" ? value : undefined;
}

function readNumber(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function sanitizeLabelSegment(value: string, maxLength: number): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, maxLength).replace(/-+$/g, "");
}

function buildBackupJobName(
  component: string,
  now: Date,
  label?: string,
): string {
  const stamp = [
    now.getUTCFullYear().toString(),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
    String(now.getUTCHours()).padStart(2, "0"),
    String(now.getUTCMinutes()).padStart(2, "0"),
    String(now.getUTCSeconds()).padStart(2, "0"),
  ].join("");

  const cleanLabel = label ? sanitizeLabelSegment(label, 12) : "";
  const suffix = cleanLabel
    ? `backup-${cleanLabel}-${stamp}`
    : `backup-${stamp}`;
  const maxPrefixLen = Math.max(1, 63 - suffix.length - 1);
  const cleanComponent = sanitizeLabelSegment(component, maxPrefixLen) || "pg";
  return `${cleanComponent}-${suffix}`;
}

function resolveApiServerUrl(explicitUrl?: string): string {
  if (explicitUrl && explicitUrl.trim().length > 0) {
    return explicitUrl.replace(/\/+$/g, "");
  }
  const host = process.env["KUBERNETES_SERVICE_HOST"];
  const port = process.env["KUBERNETES_SERVICE_PORT"] ?? "443";
  if (!host) {
    throw new Error(
      "Kubernetes API server endpoint is unavailable: KUBERNETES_SERVICE_HOST is not set",
    );
  }
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return `https://${formattedHost}:${port}`;
}

function resolveToken(explicitToken?: string, tokenPath?: string): string {
  if (explicitToken !== undefined && explicitToken.length > 0) {
    return explicitToken;
  }
  const path = tokenPath ?? DEFAULT_SA_TOKEN_PATH;
  if (existsSync(path)) {
    const token = readFileSync(path, "utf8").trim();
    if (token.length > 0) {
      return token;
    }
  }
  throw new Error(
    `Kubernetes ServiceAccount token not found at "${path}". Ensure the plugin backend runs with its provisioned ServiceAccount.`,
  );
}

function parseJobFormat(
  labels: Record<string, unknown> | undefined,
): BackupFormat {
  const raw = labels
    ? readString(labels, "moonrake.io/backup-format")
    : undefined;
  return raw === "plain" ? "plain" : "custom";
}

function deriveJobStatus(args: {
  active: number;
  succeeded: number;
  failed: number;
}): BackupJobStatus {
  if (args.succeeded > 0) return "succeeded";
  if (args.failed > 0 && args.active === 0) return "failed";
  if (args.active > 0) return "running";
  return "pending";
}

function parseJobInfo(
  raw: unknown,
  fallbackNamespace: string,
): BackupJobInfo | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const metadata = isPlainRecord(raw["metadata"]) ? raw["metadata"] : undefined;
  if (!metadata) {
    return null;
  }
  const jobName = readString(metadata, "name");
  if (!jobName) {
    return null;
  }
  const namespace = readString(metadata, "namespace") ?? fallbackNamespace;
  const createdAt =
    readString(metadata, "creationTimestamp") ?? new Date().toISOString();
  const labels = isPlainRecord(metadata["labels"])
    ? metadata["labels"]
    : undefined;
  const statusObj = isPlainRecord(raw["status"]) ? raw["status"] : undefined;

  const active = statusObj ? (readNumber(statusObj, "active") ?? 0) : 0;
  const succeeded = statusObj ? (readNumber(statusObj, "succeeded") ?? 0) : 0;
  const failed = statusObj ? (readNumber(statusObj, "failed") ?? 0) : 0;
  const startedAt = statusObj ? readString(statusObj, "startTime") : undefined;
  const completedAt = statusObj
    ? readString(statusObj, "completionTime")
    : undefined;

  return {
    jobName,
    namespace,
    status: deriveJobStatus({ active, succeeded, failed }),
    format: parseJobFormat(labels),
    createdAt,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    active,
    succeeded,
    failed,
  };
}

function buildBackupJobManifest(args: {
  jobName: string;
  namespace: string;
  component: string;
  pgVersion: string;
  format: BackupFormat;
}): Record<string, unknown> {
  const credentialsSecret = `${args.component}-credentials`;
  const dumpFlag = args.format === "plain" ? "-Fp" : "-Fc";
  const ext = args.format === "plain" ? "sql" : "dump";
  const outputPath = `/tmp/${args.jobName}.${ext}`;

  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: args.jobName,
      namespace: args.namespace,
      labels: {
        "app.kubernetes.io/managed-by": "moonrake-plugin-postgres",
        "moonrake.io/component": args.component,
        "moonrake.io/backup-type": "pg-dump",
        "moonrake.io/backup-format": args.format,
      },
    },
    spec: {
      backoffLimit: 1,
      ttlSecondsAfterFinished: 86400,
      template: {
        metadata: {
          labels: {
            "app.kubernetes.io/managed-by": "moonrake-plugin-postgres",
            "moonrake.io/component": args.component,
            "moonrake.io/backup-type": "pg-dump",
          },
        },
        spec: {
          restartPolicy: "Never",
          containers: [
            {
              name: "pg-dump",
              image: `postgres:${args.pgVersion}-alpine`,
              command: [
                "sh",
                "-c",
                `set -euo pipefail; pg_dump ${dumpFlag} -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -f "${outputPath}" && ls -lh "${outputPath}"`,
              ],
              env: [
                {
                  name: "PGHOST",
                  value: `${args.component}.${args.namespace}.svc`,
                },
                {
                  name: "PGPORT",
                  value: "5432",
                },
                {
                  name: "PGDATABASE",
                  valueFrom: {
                    secretKeyRef: {
                      name: credentialsSecret,
                      key: "database",
                    },
                  },
                },
                {
                  name: "PGUSER",
                  valueFrom: {
                    secretKeyRef: {
                      name: credentialsSecret,
                      key: "username",
                    },
                  },
                },
                {
                  name: "PGPASSWORD",
                  valueFrom: {
                    secretKeyRef: {
                      name: credentialsSecret,
                      key: "password",
                    },
                  },
                },
              ],
            },
          ],
        },
      },
    },
  };
}

function createClient(config: CreateK8sJobsClientArgs = {}): K8sJobsClient {
  const fetchImpl = config.fetchFn ?? fetch;
  const nowFn = config.now ?? (() => new Date());

  const createBackupJob = async (
    args: CreateBackupJobArgs,
  ): Promise<BackupJobInfo> => {
    const apiServer = resolveApiServerUrl(config.apiServerUrl);
    const token = resolveToken(config.token, config.tokenPath);
    const jobName = buildBackupJobName(args.component, nowFn(), args.label);
    const manifest = buildBackupJobManifest({
      jobName,
      namespace: args.namespace,
      component: args.component,
      pgVersion: args.pgVersion,
      format: args.format,
    });

    const url = `${apiServer}/apis/batch/v1/namespaces/${encodeURIComponent(args.namespace)}/jobs`;
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(manifest),
      signal: args.signal,
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      throw new Error(
        `Failed to create backup Job in namespace "${args.namespace}" (HTTP ${response.status}): ${errBody || response.statusText}`,
      );
    }

    const body: unknown = await response.json();
    const parsed = parseJobInfo(body, args.namespace);
    if (!parsed) {
      return {
        jobName,
        namespace: args.namespace,
        status: "pending",
        format: args.format,
        createdAt: nowFn().toISOString(),
        active: 0,
        succeeded: 0,
        failed: 0,
      };
    }
    return parsed;
  };

  const listBackupJobs = async (
    args: ListBackupJobsArgs,
  ): Promise<readonly BackupJobInfo[]> => {
    const apiServer = resolveApiServerUrl(config.apiServerUrl);
    const token = resolveToken(config.token, config.tokenPath);
    const labelSelector = `moonrake.io/component=${args.component},moonrake.io/backup-type=pg-dump`;
    const url = `${apiServer}/apis/batch/v1/namespaces/${encodeURIComponent(args.namespace)}/jobs?labelSelector=${encodeURIComponent(labelSelector)}`;

    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      signal: args.signal,
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      throw new Error(
        `Failed to list backup Jobs in namespace "${args.namespace}" (HTTP ${response.status}): ${errBody || response.statusText}`,
      );
    }

    const body: unknown = await response.json();
    if (!isPlainRecord(body) || !Array.isArray(body["items"])) {
      return [];
    }

    const jobs: BackupJobInfo[] = [];
    for (const item of body["items"]) {
      const parsed = parseJobInfo(item, args.namespace);
      if (parsed) {
        jobs.push(parsed);
      }
    }

    jobs.sort((a, b) =>
      a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
    );
    return jobs;
  };

  return {
    createBackupJob,
    listBackupJobs,
  };
}

export const k8sJobs = {
  buildBackupJobName,
  buildBackupJobManifest,
  createClient,
};
