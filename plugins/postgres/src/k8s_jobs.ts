import {
  ApiException,
  BatchV1Api,
  type ConfigurationOptions,
  KubeConfig,
  Observable,
  type ObservableMiddleware,
  type V1Job,
} from "@kubernetes/client-node";
import { PluginError, type PluginErrorCode } from "@moonrake/plugin";

function httpStatusToPluginErrorCode(status: number): PluginErrorCode {
  if (status === 400 || status === 422) return "BAD_REQUEST";
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status >= 500) return "UNAVAILABLE";
  return "INTERNAL";
}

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

export interface BuildBackupJobManifestArgs {
  readonly jobName: string;
  readonly namespace: string;
  readonly component: string;
  readonly pgVersion: string;
  readonly format: BackupFormat;
}

export interface K8sJobsClient {
  readonly createBackupJob: (
    args: CreateBackupJobArgs,
  ) => Promise<BackupJobInfo>;
  readonly listBackupJobs: (
    args: ListBackupJobsArgs,
  ) => Promise<readonly BackupJobInfo[]>;
}

export type K8sJobsClientFactory = () => K8sJobsClient;

export interface CreateK8sJobsClientArgs {
  readonly kubeConfig?: KubeConfig;
  readonly apiServerUrl?: string;
  readonly token?: string;
  readonly batchApi?: Pick<
    BatchV1Api,
    "createNamespacedJob" | "listNamespacedJob"
  >;
  readonly now?: () => Date;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatTimestamp(value: Date | string | undefined): string | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

function extractBodyMessage(body: unknown): string | undefined {
  if (typeof body === "string" && body.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (isPlainRecord(parsed) && typeof parsed["message"] === "string") {
        return parsed["message"];
      }
    } catch {
      return body;
    }
    return body;
  }
  if (Buffer.isBuffer(body) && body.length > 0) {
    return extractBodyMessage(body.toString("utf8"));
  }
  if (isPlainRecord(body) && typeof body["message"] === "string") {
    return body["message"];
  }
  return undefined;
}

function mapK8sError(err: unknown, context: string): never {
  if (err instanceof PluginError) {
    throw err;
  }
  if (err instanceof ApiException) {
    const detail = extractBodyMessage(err.body) ?? err.message;
    throw new PluginError(
      httpStatusToPluginErrorCode(err.code),
      `${context} (HTTP ${err.code}): ${detail}`,
      { cause: err },
    );
  }
  throw err;
}

function buildRequestOptions(
  signal?: AbortSignal,
): ConfigurationOptions | undefined {
  if (!signal) {
    return undefined;
  }
  const signalMiddleware: ObservableMiddleware = {
    pre(request) {
      request.setSignal(signal);
      return new Observable(Promise.resolve(request));
    },
    post(response) {
      return new Observable(Promise.resolve(response));
    },
  };
  return {
    middleware: [signalMiddleware],
    middlewareMergeStrategy: "append",
  };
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

function parseJobFormat(
  labels: Readonly<Record<string, string>> | undefined,
): BackupFormat {
  const raw = labels?.["moonrake.io/backup-format"];
  return raw === "plain" ? "plain" : "custom";
}

function deriveJobStatus(args: {
  readonly active: number;
  readonly succeeded: number;
  readonly failed: number;
}): BackupJobStatus {
  if (args.succeeded > 0) return "succeeded";
  if (args.failed > 0 && args.active === 0) return "failed";
  if (args.active > 0) return "running";
  return "pending";
}

function mapJobInfo(
  job: V1Job,
  fallbackNamespace: string,
  nowFn: () => Date,
): BackupJobInfo | null {
  const jobName = job.metadata?.name;
  if (!jobName) {
    return null;
  }
  const namespace = job.metadata?.namespace ?? fallbackNamespace;
  const createdAt =
    formatTimestamp(job.metadata?.creationTimestamp) ?? nowFn().toISOString();
  const active = job.status?.active ?? 0;
  const succeeded = job.status?.succeeded ?? 0;
  const failed = job.status?.failed ?? 0;
  const startedAt = formatTimestamp(job.status?.startTime);
  const completedAt = formatTimestamp(job.status?.completionTime);

  return {
    jobName,
    namespace,
    status: deriveJobStatus({ active, succeeded, failed }),
    format: parseJobFormat(job.metadata?.labels),
    createdAt,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    active,
    succeeded,
    failed,
  };
}

function buildBackupJobManifest(args: BuildBackupJobManifestArgs): V1Job {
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

function buildKubeConfig(config: CreateK8sJobsClientArgs): KubeConfig {
  if (config.kubeConfig) {
    return config.kubeConfig;
  }
  const kc = new KubeConfig();
  if (config.apiServerUrl) {
    const server = config.apiServerUrl.replace(/\/+$/g, "");
    kc.loadFromClusterAndUser(
      {
        name: "custom",
        server,
        skipTLSVerify: server.startsWith("http://"),
      },
      {
        name: "custom-user",
        token: config.token,
      },
    );
    return kc;
  }
  kc.loadFromDefault();
  return kc;
}

function createClient(config: CreateK8sJobsClientArgs = {}): K8sJobsClient {
  const nowFn = config.now ?? (() => new Date());
  let cachedBatchApi = config.batchApi;

  const getBatchApi = () => {
    if (!cachedBatchApi) {
      cachedBatchApi = buildKubeConfig(config).makeApiClient(BatchV1Api);
    }
    return cachedBatchApi;
  };

  const createBackupJob = async (
    args: CreateBackupJobArgs,
  ): Promise<BackupJobInfo> => {
    const jobName = buildBackupJobName(args.component, nowFn(), args.label);
    const manifest = buildBackupJobManifest({
      jobName,
      namespace: args.namespace,
      component: args.component,
      pgVersion: args.pgVersion,
      format: args.format,
    });

    try {
      const created = await getBatchApi().createNamespacedJob(
        {
          namespace: args.namespace,
          body: manifest,
        },
        buildRequestOptions(args.signal),
      );
      const parsed = mapJobInfo(created, args.namespace, nowFn);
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
    } catch (err) {
      mapK8sError(
        err,
        `Failed to create backup Job in namespace "${args.namespace}"`,
      );
    }
  };

  const listBackupJobs = async (
    args: ListBackupJobsArgs,
  ): Promise<readonly BackupJobInfo[]> => {
    const labelSelector = `moonrake.io/component=${args.component},moonrake.io/backup-type=pg-dump`;

    try {
      const list = await getBatchApi().listNamespacedJob(
        {
          namespace: args.namespace,
          labelSelector,
        },
        buildRequestOptions(args.signal),
      );

      const jobs: BackupJobInfo[] = [];
      for (const item of list.items) {
        const parsed = mapJobInfo(item, args.namespace, nowFn);
        if (parsed) {
          jobs.push(parsed);
        }
      }

      jobs.sort((a, b) =>
        a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
      );
      return jobs;
    } catch (err) {
      mapK8sError(
        err,
        `Failed to list backup Jobs in namespace "${args.namespace}"`,
      );
    }
  };

  return {
    createBackupJob,
    listBackupJobs,
  };
}

let cachedDefaultClient: K8sJobsClient | null = null;

const defaultClientFactory: K8sJobsClientFactory = () => {
  if (cachedDefaultClient === null) {
    cachedDefaultClient = createClient();
  }
  return cachedDefaultClient;
};

let clientFactory: K8sJobsClientFactory = defaultClientFactory;

function setClientFactory(factory: K8sJobsClientFactory): void {
  clientFactory = factory;
}

function resetClientFactory(): void {
  clientFactory = defaultClientFactory;
  cachedDefaultClient = null;
}

function getClient(): K8sJobsClient {
  return clientFactory();
}

export const k8sJobs = {
  buildBackupJobName,
  buildBackupJobManifest,
  createClient,
  getClient,
  setClientFactory,
  resetClientFactory,
};
