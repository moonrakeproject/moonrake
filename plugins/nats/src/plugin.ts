import { definePlugin } from "@moonrake/plugin";
import { createNatsActions } from "./actions/index.ts";
import { nats } from "./component.ts";
import type { NatsMiddlewareArgs } from "./middleware.ts";

export type CreateNatsPluginArgs = NatsMiddlewareArgs;

function createNatsPlugin(args: CreateNatsPluginArgs = {}) {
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
    components: { nats },
    actions: createNatsActions(args),
  });
}

export const natsPlugin = { create: createNatsPlugin };
export const plugin = createNatsPlugin();
export default plugin;
