import { z } from "zod";
import type { WithJetStream } from "../../middleware.ts";

export const streamSummarySchema = z.object({
  name: z.string(),
  subjects: z.array(z.string()),
  messages: z.number().int(),
  bytes: z.number().int(),
  consumers: z.number().int(),
  retention: z.string(),
  storage: z.string(),
  firstSeq: z.number().int(),
  lastSeq: z.number().int(),
  created: z.string(),
});

export function createStreamsListAction(withJetStream: WithJetStream) {
  return withJetStream.query
    .role("viewer")
    .displayName("List Streams")
    .description("List JetStream streams and message/storage statistics")
    .output(
      z.object({
        streams: z.array(streamSummarySchema),
      }),
    )
    .handler(async ({ ctx }) => {
      const streams = await ctx.nats.listStreams();
      return {
        streams: streams.map((s) => ({
          ...s,
          subjects: [...s.subjects],
        })),
      };
    });
}
