import { z } from "zod";
import { backupJob } from "../../backup_job.ts";
import { postgres } from "../../component.ts";
import { backupJobSchema, mapBackupJob } from "./list.ts";

export const create = postgres.mutation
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
    const pgVersion = ctx.settings.version.trim() || "17";
    const jobName = backupJob.buildName({
      component: ctx.component,
      label: input.label,
    });
    const manifest = backupJob.buildManifest({
      jobName,
      namespace: ctx.namespace,
      component: ctx.component,
      serviceHost: ctx.serviceHost,
      pgVersion,
      format: input.format,
    });

    const created = await ctx.getBatchApi().createNamespacedJob({
      namespace: ctx.namespace,
      body: manifest,
    });
    return (
      mapBackupJob(created, ctx.namespace) ?? {
        jobName,
        namespace: ctx.namespace,
        status: "pending",
        format: input.format,
        createdAt: new Date().toISOString(),
        active: 0,
        succeeded: 0,
        failed: 0,
      }
    );
  });
