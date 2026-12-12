import type { V1Job } from "@kubernetes/client-node";
import { z } from "zod";
import { postgres } from "../../component.ts";

export const backupJobSchema = z.object({
  jobName: z.string(),
  namespace: z.string(),
  status: z.enum(["pending", "running", "succeeded", "failed"]),
  format: z.enum(["custom", "plain"]),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  active: z.number().int(),
  succeeded: z.number().int(),
  failed: z.number().int(),
});

export type BackupJobSummary = z.output<typeof backupJobSchema>;

function formatTimestamp(value: Date | string | undefined): string | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function mapBackupJob(
  job: V1Job,
  fallbackNamespace: string,
): BackupJobSummary | null {
  const jobName = job.metadata?.name;
  if (!jobName) {
    return null;
  }
  const active = job.status?.active ?? 0;
  const succeeded = job.status?.succeeded ?? 0;
  const failed = job.status?.failed ?? 0;
  const status =
    succeeded > 0
      ? "succeeded"
      : failed > 0 && active === 0
        ? "failed"
        : active > 0
          ? "running"
          : "pending";
  const startedAt = formatTimestamp(job.status?.startTime);
  const completedAt = formatTimestamp(job.status?.completionTime);

  return {
    jobName,
    namespace: job.metadata?.namespace ?? fallbackNamespace,
    status,
    format:
      job.metadata?.labels?.["moonrake.io/backup-format"] === "plain"
        ? "plain"
        : "custom",
    createdAt:
      formatTimestamp(job.metadata?.creationTimestamp) ??
      new Date().toISOString(),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    active,
    succeeded,
    failed,
  };
}

export const list = postgres.query
  .role("viewer")
  .displayName("List Backups")
  .description("List Kubernetes pg_dump backup Jobs for this database")
  .output(
    z.object({
      backups: z.array(backupJobSchema),
    }),
  )
  .handler(async ({ ctx }) => {
    const labelSelector = `moonrake.io/component=${ctx.component},moonrake.io/backup-type=pg-dump`;
    const res = await ctx.getBatchApi().listNamespacedJob({
      namespace: ctx.namespace,
      labelSelector,
    });

    const backups: BackupJobSummary[] = [];
    for (const item of res.items) {
      const mapped = mapBackupJob(item, ctx.namespace);
      if (mapped !== null) {
        backups.push(mapped);
      }
    }
    backups.sort((a, b) =>
      a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
    );
    return { backups };
  });
