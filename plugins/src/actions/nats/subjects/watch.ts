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

export interface NatsMessageLike {
  readonly subject: string;
  readonly data: Uint8Array;
  readonly headers?: Iterable<[string, string[]]>;
}

export interface NatsSubscriptionLike extends AsyncIterable<NatsMessageLike> {
  unsubscribe(): void;
}

export interface NatsConnectionLike {
  subscribe(subject: string): NatsSubscriptionLike;
}

export interface WatchSubjectArgs {
  readonly subject: string;
  readonly signal: AbortSignal;
  readonly getNats: () => Promise<NatsConnectionLike>;
}

export interface WatchMessageEvent {
  readonly event: "message";
  readonly data: {
    readonly subject: string;
    readonly payload: string;
    readonly headers: Record<string, string>;
    readonly timestamp: string;
  };
}

export async function* watchSubject(
  args: WatchSubjectArgs,
): AsyncGenerator<WatchMessageEvent> {
  const subject = assertNonBlankSubject(args.subject);
  if (args.signal.aborted) {
    return;
  }

  const nc = await args.getNats();
  if (args.signal.aborted) {
    return;
  }

  const sub = nc.subscribe(subject);
  let unsubscribed = false;
  const unsubscribe = () => {
    if (unsubscribed) {
      return;
    }
    unsubscribed = true;
    sub.unsubscribe();
  };
  const onAbort = () => {
    unsubscribe();
  };

  try {
    args.signal.addEventListener("abort", onAbort, { once: true });
    if (args.signal.aborted) {
      return;
    }

    for await (const msg of sub) {
      if (args.signal.aborted) {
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
    args.signal.removeEventListener("abort", onAbort);
    unsubscribe();
  }
}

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
    yield* watchSubject({
      subject: input.subject,
      signal: ctx.signal,
      getNats: ctx.getNats,
    });
  });
