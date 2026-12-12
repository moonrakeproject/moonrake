import { PluginError } from "@moonrake/plugin";
import { nats } from "./component.ts";
import { type NatsConnector, natsClient } from "./nats_client.ts";

export interface NatsMiddlewareArgs {
  readonly connector?: NatsConnector;
}

export function createNatsMiddleware(args: NatsMiddlewareArgs = {}) {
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

  return { withNats, withJetStream };
}

export type WithNats = ReturnType<typeof createNatsMiddleware>["withNats"];
export type WithJetStream = ReturnType<
  typeof createNatsMiddleware
>["withJetStream"];
