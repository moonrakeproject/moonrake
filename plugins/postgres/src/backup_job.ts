import type { V1Job } from "@kubernetes/client-node";

export type BackupFormat = "custom" | "plain";

export interface BuildBackupJobNameArgs {
  readonly component: string;
  readonly now?: Date;
  readonly label?: string;
}

export interface BuildBackupJobManifestArgs {
  readonly jobName: string;
  readonly namespace: string;
  readonly component: string;
  readonly serviceHost?: string;
  readonly pgVersion: string;
  readonly format: BackupFormat;
}

function sanitizeLabel(value: string, maxLength: number): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");
}

function buildName(args: BuildBackupJobNameArgs): string {
  const now = args.now ?? new Date();
  const stamp = [
    now.getUTCFullYear().toString(),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
    String(now.getUTCHours()).padStart(2, "0"),
    String(now.getUTCMinutes()).padStart(2, "0"),
    String(now.getUTCSeconds()).padStart(2, "0"),
  ].join("");
  const cleanLabel = args.label ? sanitizeLabel(args.label, 12) : "";
  const suffix = cleanLabel
    ? `backup-${cleanLabel}-${stamp}`
    : `backup-${stamp}`;
  const cleanComponent =
    sanitizeLabel(args.component, Math.max(1, 63 - suffix.length - 1)) || "pg";
  return `${cleanComponent}-${suffix}`;
}

function buildManifest(args: BuildBackupJobManifestArgs): V1Job {
  const secretName = `${args.component}-credentials`;
  const dumpFlag = args.format === "plain" ? "-Fp" : "-Fc";
  const outputPath = `/tmp/${args.jobName}.${args.format === "plain" ? "sql" : "dump"}`;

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
                  value:
                    args.serviceHost ||
                    `${args.component}.${args.namespace}.svc`,
                },
                { name: "PGPORT", value: "5432" },
                {
                  name: "PGDATABASE",
                  valueFrom: {
                    secretKeyRef: { name: secretName, key: "database" },
                  },
                },
                {
                  name: "PGUSER",
                  valueFrom: {
                    secretKeyRef: { name: secretName, key: "username" },
                  },
                },
                {
                  name: "PGPASSWORD",
                  valueFrom: {
                    secretKeyRef: { name: secretName, key: "password" },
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

export const backupJob = { buildName, buildManifest };
