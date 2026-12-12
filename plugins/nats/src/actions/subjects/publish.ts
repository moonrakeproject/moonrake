import { PluginError } from "@moonrake/plugin";
import { z } from "zod";
import type { WithNats } from "../../middleware.ts";

export function assertNonBlankSubject(subject: string): string {
  const trimmed = subject.trim();
  if (trimmed.length === 0) {
    throw new PluginError("BAD_REQUEST", "NATS subject must not be empty");
  }
  return trimmed;
}

export function createSubjectsPublishAction(withNats: WithNats) {
  return withNats.mutation
    .role("editor")
    .displayName("Publish Message")
    .description("Publish a message to a NATS subject with optional headers")
    .input(
      z.object({
        subject: z.string().min(1),
        payload: z.string(),
        headers: z.record(z.string(), z.string()).optional(),
      }),
    )
    .output(
      z.object({
        subject: z.string(),
        bytes: z.number().int(),
        publishedAt: z.string(),
      }),
    )
    .handler(async ({ ctx, input }) => {
      const subject = assertNonBlankSubject(input.subject);
      const result = await ctx.nats.publish({
        subject,
        payload: input.payload,
        headers: input.headers,
      });
      return {
        subject,
        bytes: result.bytes,
        publishedAt: new Date().toISOString(),
      };
    });
}
