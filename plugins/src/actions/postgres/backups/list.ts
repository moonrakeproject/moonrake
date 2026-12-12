import type { PlatformJobInfo, PlatformJobPhase } from "@moonrake/plugin";
import { z } from "zod";
import { postgres } from "../../../components/postgres/index.ts";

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

function mapPhaseToStatus(phase: PlatformJobPhase): BackupJobSummary["status"] {
  switch (phase) {
    case "Succeeded":
      return "succeeded";
    case "Failed":
      return "failed";
    case "Running":
      return "running";
    case "Pending":
      return "pending";
  }
}

export function mapBackupJob(
  job: PlatformJobInfo,
  namespace: string,
): BackupJobSummary {
  const jobName =
    job.jobName && job.jobName.length > 0 ? job.jobName : job.name;
  const startedAt =
    job.startedAt && job.startedAt.length > 0 ? job.startedAt : undefined;
  const completedAt =
    job.completedAt && job.completedAt.length > 0 ? job.completedAt : undefined;

  return {
    jobName,
    namespace,
    status: mapPhaseToStatus(job.phase),
    format: job.labels["format"] === "plain" ? "plain" : "custom",
    createdAt:
      job.createdAt.length > 0 ? job.createdAt : new Date().toISOString(),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    active: job.active,
    succeeded: job.succeeded,
    failed: job.failed,
  };
}

export const list = postgres.query
  .role("viewer")
  .displayName("List Backups")
  .description("List pg_dump backup jobs for this database")
  .output(
    z.object({
      backups: z.array(backupJobSchema),
    }),
  )
  .handler(async ({ ctx }) => {
    const jobs = await ctx.platform.jobs.list();
    const backups = jobs.map((job) => mapBackupJob(job, ctx.namespace));
    backups.sort((a, b) =>
      a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
    );
    return { backups };
  });
