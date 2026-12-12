import { definePlugin } from "@moonrake/plugin";
import { actions } from "./actions/index.ts";
import { nats } from "./components/nats/index.ts";

export const plugin = definePlugin({
  name: "nats",
  displayName: "NATS",
  description:
    "Managed NATS JetStream messaging with stream explorer, publisher, and live subject watcher",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-nats",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-nats-backend:0.1.0",
    port: 8080,
  },
  components: { nats },
  actions,
  capabilities: [],
});

export default plugin;
