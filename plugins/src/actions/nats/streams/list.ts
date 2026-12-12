import type { StreamInfo } from "nats";
import { z } from "zod";
import { nats } from "../../../components/nats/index.ts";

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

export type StreamSummary = z.output<typeof streamSummarySchema>;

export function toStreamSummary(info: StreamInfo): StreamSummary {
  return {
    name: info.config.name,
    subjects: [...(info.config.subjects ?? [])],
    messages: info.state.messages,
    bytes: info.state.bytes,
    consumers: info.state.consumer_count,
    retention: info.config.retention,
    storage: info.config.storage,
    firstSeq: info.state.first_seq,
    lastSeq: info.state.last_seq,
    created: info.created,
  };
}

export const list = nats.query
  .role("viewer")
  .displayName("List Streams")
  .description("List JetStream streams and message/storage statistics")
  .output(
    z.object({
      streams: z.array(streamSummarySchema),
    }),
  )
  .handler(async ({ ctx }) => {
    const { jsm } = await ctx.jetstream();
    const streams: StreamSummary[] = [];
    for await (const info of jsm.streams.list()) {
      streams.push(toStreamSummary(info));
    }
    streams.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { streams };
  });
