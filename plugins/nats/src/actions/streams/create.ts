import { PluginError } from "@moonrake/plugin";
import { z } from "zod";
import type { WithJetStream } from "../../middleware.ts";
import { streamSummarySchema } from "./list.ts";

export function createStreamsCreateAction(withJetStream: WithJetStream) {
  return withJetStream.mutation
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
        retention: z
          .enum(["limits", "interest", "workqueue"])
          .default("limits"),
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
      const created = await ctx.nats.createStream({
        name: input.name,
        subjects,
        retention: input.retention,
        storage: input.storage,
        maxMsgs: input.maxMsgs,
        maxBytes: input.maxBytes,
      });
      return {
        ...created,
        subjects: [...created.subjects],
      };
    });
}
