import { z } from "zod";
import type { WithK8sJobs } from "../../middleware.ts";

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

export function createBackupsListAction(withK8sJobs: WithK8sJobs) {
  return withK8sJobs.query
    .role("viewer")
    .displayName("List Backups")
    .description("List Kubernetes pg_dump backup Jobs for this database")
    .output(
      z.object({
        backups: z.array(backupJobSchema),
      }),
    )
    .handler(async ({ ctx }) => {
      const backups = await ctx.jobs.listBackupJobs({
        namespace: ctx.namespace,
        component: ctx.component,
        signal: ctx.signal,
      });
      return { backups: [...backups] };
    });
}
