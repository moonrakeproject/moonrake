import { z } from "zod";
import { nats } from "../../../components/nats/index.ts";
import { assertNonBlankSubject } from "./publish.ts";

const decoder = new TextDecoder();

const messageEventSchema = z.object({
  subject: z.string(),
  payload: z.string(),
  headers: z.record(z.string(), z.string()),
  timestamp: z.string(),
});

export const watch = nats.stream
  .role("viewer")
  .displayName("Watch Subject")
  .description(
    "Subscribe to a NATS subject pattern (e.g. orders.>) and stream live messages",
  )
  .input(
    z.object({
      subject: z.string().min(1),
    }),
  )
  .output(messageEventSchema)
  .handler(async function* ({ ctx, input }) {
    const subject = assertNonBlankSubject(input.subject);
    if (ctx.signal.aborted) {
      return;
    }

    const nc = await ctx.getNats();
    const sub = nc.subscribe(subject);
    const onAbort = () => {
      sub.unsubscribe();
    };
    ctx.signal.addEventListener("abort", onAbort, { once: true });

    try {
      for await (const msg of sub) {
        if (ctx.signal.aborted) {
          break;
        }
        const msgHeaders: Record<string, string> = {};
        if (msg.headers) {
          for (const [k, values] of msg.headers) {
            msgHeaders[k] = values.join(", ");
          }
        }
        yield {
          event: "message",
          data: {
            subject: msg.subject,
            payload: decoder.decode(msg.data),
            headers: msgHeaders,
            timestamp: new Date().toISOString(),
          },
        };
      }
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
      sub.unsubscribe();
    }
  });
