import { z } from "zod";
import type { WithJetStream } from "../../middleware.ts";

const consumerSummarySchema = z.object({
  name: z.string(),
  stream: z.string(),
  durableName: z.string(),
  filterSubject: z.string(),
  ackPolicy: z.string(),
  deliverPolicy: z.string(),
  numPending: z.number().int(),
  numAckPending: z.number().int(),
  numRedelivered: z.number().int(),
  created: z.string(),
});

export function createStreamsConsumersAction(withJetStream: WithJetStream) {
  return withJetStream.query
    .role("viewer")
    .displayName("List Consumers")
    .description("List JetStream consumers for a specific stream")
    .input(
      z.object({
        stream: z.string().min(1),
      }),
    )
    .output(
      z.object({
        stream: z.string(),
        consumers: z.array(consumerSummarySchema),
      }),
    )
    .handler(async ({ ctx, input }) => {
      const consumers = await ctx.nats.listConsumers(input.stream);
      return {
        stream: input.stream,
        consumers: [...consumers],
      };
    });
}
