import { definePlugin } from "@moonrake/plugin";
import { actions } from "./actions/index.ts";
import { components } from "./components/index.ts";
import panels from "./panels.ts";

export const plugin = definePlugin({
  name: "valkey",
  displayName: "Valkey",
  description:
    "Managed Valkey in-memory data store with interactive key browser",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-valkey",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-valkey-backend:0.1.0",
    port: 8080,
  },
  components,
  actions,
  panels,
  capabilities: [],
});

export default plugin;
