import { z } from "zod";
import { nats } from "../../../components/nats/index.ts";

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

export const consumers = nats.query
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
    const { jsm } = await ctx.jetstream();
    const items: z.output<typeof consumerSummarySchema>[] = [];
    for await (const info of jsm.consumers.list(input.stream)) {
      items.push({
        name: info.name,
        stream: info.stream_name || input.stream,
        durableName: info.config.durable_name ?? "",
        filterSubject: info.config.filter_subject ?? "",
        ackPolicy: info.config.ack_policy,
        deliverPolicy: info.config.deliver_policy,
        numPending: info.num_pending,
        numAckPending: info.num_ack_pending,
        numRedelivered: info.num_redelivered,
        created: info.created,
      });
    }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { stream: input.stream, consumers: items };
  });
