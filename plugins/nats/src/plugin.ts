import { definePlugin, PluginError } from "@moonrake/plugin";
import { z } from "zod";
import { nats } from "./component.ts";
import { type NatsConnector, natsClient } from "./nats_client.ts";

export interface CreateNatsPluginArgs {
  readonly connector?: NatsConnector;
}

const streamSummarySchema = z.object({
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

const messageEventSchema = z.object({
  subject: z.string(),
  payload: z.string(),
  headers: z.record(z.string(), z.string()),
  timestamp: z.string(),
});

function assertNonBlankSubject(subject: string): string {
  const trimmed = subject.trim();
  if (trimmed.length === 0) {
    throw new PluginError("BAD_REQUEST", "NATS subject must not be empty");
  }
  return trimmed;
}

function createNatsPlugin(args: CreateNatsPluginArgs = {}) {
  const connector = args.connector ?? natsClient.createDefaultConnector();

  const withNats = nats.use(async ({ ctx, next }) => {
    const client = await connector.connect(ctx.connection);
    try {
      return await next({ nats: client });
    } finally {
      await client.close();
    }
  });

  const withJetStream = nats
    .use(async ({ ctx, next }) => {
      if (!ctx.settings.jetstreamEnabled) {
        throw new PluginError(
          "PRECONDITION_FAILED",
          "JetStream is disabled in component settings",
        );
      }
      return next();
    })
    .use(async ({ ctx, next }) => {
      const client = await connector.connect(ctx.connection);
      try {
        return await next({ nats: client });
      } finally {
        await client.close();
      }
    });

  return definePlugin({
    name: "nats",
    displayName: "NATS",
    description:
      "Managed NATS JetStream messaging with stream explorer, publisher, and live subject watcher",
    version: "0.1.0",
    repository: "https://github.com/moonrakeproject/plugin-nats",
    backend: {
      image: "ghcr.io/moonrakeproject/plugin-nats:0.1.0",
      port: 8080,
    },
    components: {
      nats,
    },
    actions: {
      streams: {
        list: withJetStream.query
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
          }),

        consumers: withJetStream.query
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
          }),

        create: withJetStream.mutation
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
          }),
      },

      subjects: {
        publish: withNats.mutation
          .role("editor")
          .displayName("Publish Message")
          .description(
            "Publish a message to a NATS subject with optional headers",
          )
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
          }),

        watch: withNats.stream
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
          }),
      },
    },
  });
}

export const natsPlugin = {
  create: createNatsPlugin,
};

export const plugin = createNatsPlugin();

export default plugin;
