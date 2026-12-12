import { z } from "zod";
import type { WithNats } from "../../middleware.ts";
import { assertNonBlankSubject } from "./publish.ts";

const messageEventSchema = z.object({
  subject: z.string(),
  payload: z.string(),
  headers: z.record(z.string(), z.string()),
  timestamp: z.string(),
});

export function createSubjectsWatchAction(withNats: WithNats) {
  return withNats.stream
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

      const sub = ctx.nats.subscribe(subject);
      const onAbort = () => {
        sub.unsubscribe();
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      try {
        for await (const msg of sub) {
          if (ctx.signal.aborted) {
            break;
          }
          yield {
            event: "message",
            data: {
              subject: msg.subject,
              payload: msg.payload,
              headers: { ...msg.headers },
              timestamp: msg.timestamp,
            },
          };
        }
      } finally {
        ctx.signal.removeEventListener("abort", onAbort);
        sub.unsubscribe();
      }
    });
}
