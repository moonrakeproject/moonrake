import { z } from "zod";
import type { WithK8sJobs } from "../../middleware.ts";
import { backupJobSchema } from "./list.ts";

export function createBackupsCreateAction(withK8sJobs: WithK8sJobs) {
  return withK8sJobs.mutation
    .role("deployer")
    .displayName("Create Backup")
    .description(
      "Trigger a Kubernetes batch/v1 Job running pg_dump in the component namespace",
    )
    .input(
      z
        .object({
          format: z.enum(["custom", "plain"]).default("custom"),
          label: z.string().max(32).optional(),
        })
        .default({ format: "custom" }),
    )
    .output(backupJobSchema)
    .handler(async ({ ctx, input }) => {
      const pgVersion =
        ctx.settings.version.trim().length > 0
          ? ctx.settings.version.trim()
          : "17";

      return ctx.jobs.createBackupJob({
        namespace: ctx.namespace,
        component: ctx.component,
        serviceHost: ctx.serviceHost,
        pgVersion,
        format: input.format,
        label: input.label,
        signal: ctx.signal,
      });
    });
}
