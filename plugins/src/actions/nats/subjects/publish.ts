import { PluginError } from "@moonrake/plugin";
import { headers as createHeaders } from "nats";
import { z } from "zod";
import { nats } from "../../../components/nats/index.ts";

const encoder = new TextEncoder();

export function assertNonBlankSubject(subject: string): string {
  const trimmed = subject.trim();
  if (trimmed.length === 0) {
    throw new PluginError("BAD_REQUEST", "NATS subject must not be empty");
  }
  return trimmed;
}

export const publish = nats.mutation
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
    const data = encoder.encode(input.payload);
    const nc = await ctx.getNats();

    const entries = input.headers ? Object.entries(input.headers) : [];
    if (entries.length > 0) {
      const hdrs = createHeaders();
      for (const [k, v] of entries) {
        hdrs.set(k, v);
      }
      nc.publish(subject, data, { headers: hdrs });
    } else {
      nc.publish(subject, data);
    }
    await nc.flush();

    return {
      subject,
      bytes: data.byteLength,
      publishedAt: new Date().toISOString(),
    };
  });
