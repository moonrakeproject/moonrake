import { PluginError } from "@moonrake/plugin";
import { RetentionPolicy, StorageType } from "nats";
import { z } from "zod";
import { nats } from "../../../components/nats/index.ts";
import { streamSummarySchema, toStreamSummary } from "./list.ts";

const RETENTION_MAP: Record<
  "limits" | "interest" | "workqueue",
  RetentionPolicy
> = {
  limits: RetentionPolicy.Limits,
  interest: RetentionPolicy.Interest,
  workqueue: RetentionPolicy.Workqueue,
};

const STORAGE_MAP: Record<"file" | "memory", StorageType> = {
  file: StorageType.File,
  memory: StorageType.Memory,
};

export const create = nats.mutation
  .role("editor")
  .displayName("Create Stream")
  .description("Create a new JetStream stream")
  .input(
    z.object({
      name: z
        .string()
        .min(1)
        .max(64)
        .regex(
          /^[A-Za-z0-9_-]+$/,
          "Stream name must be alphanumeric, '-', or '_'",
        ),
      subjects: z.array(z.string().min(1)).min(1),
      retention: z.enum(["limits", "interest", "workqueue"]).default("limits"),
      storage: z.enum(["file", "memory"]).default("file"),
      maxMsgs: z.number().int().min(-1).optional(),
      maxBytes: z.number().int().min(-1).optional(),
    }),
  )
  .output(streamSummarySchema)
  .handler(async ({ ctx, input }) => {
    const subjects = input.subjects
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (subjects.length === 0) {
      throw new PluginError(
        "BAD_REQUEST",
        "At least one non-empty subject is required",
      );
    }
    const { jsm } = await ctx.jetstream();
    const created = await jsm.streams.add({
      name: input.name,
      subjects,
      retention: RETENTION_MAP[input.retention],
      storage: STORAGE_MAP[input.storage],
      ...(input.maxMsgs !== undefined ? { max_msgs: input.maxMsgs } : {}),
      ...(input.maxBytes !== undefined ? { max_bytes: input.maxBytes } : {}),
    });
    return toStreamSummary(created);
  });
