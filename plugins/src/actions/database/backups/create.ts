import { z } from "zod";
import { database } from "../../../components/database/index.ts";
import { backupJobSchema, mapBackupJob } from "./list.ts";

export const create = database.mutation
  .role("deployer")
  .displayName("Create Backup")
  .description("Trigger a pg_dump backup job for this database")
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
    const dumpFlag = input.format === "plain" ? "-Fp" : "-Fc";
    const ext = input.format === "plain" ? "sql" : "dump";

    const job = await ctx.platform.jobs.run({
      image: `postgres:${pgVersion}-alpine`,
      command: [
        "sh",
        "-c",
        `set -eu; out="/tmp/backup-$(date -u +%Y%m%d%H%M%S).${ext}"; pg_dump ${dumpFlag} -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -f "$out" && ls -lh "$out"`,
      ],
      env: {
        PGHOST: ctx.outputs.PGHOST || ctx.serviceHost || "127.0.0.1",
        PGPORT: ctx.outputs.PGPORT || "5432",
        PGDATABASE: ctx.outputs.PGDATABASE || ctx.settings.database,
        PGUSER: ctx.outputs.PGUSER || ctx.settings.username,
      },
      secretEnv: {
        PGPASSWORD: "outputs:PGPASSWORD",
      },
      labels: {
        format: input.format,
        ...(input.label ? { label: input.label } : {}),
      },
      ttlSecondsAfterFinished: 86400,
    });

    return mapBackupJob(job, ctx.namespace);
  });
