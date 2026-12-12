import { definePlugin } from "@moonrake/plugin";
import { actions } from "./actions/index.ts";
import { components } from "./components/index.ts";
import { panels } from "./panels.ts";

export default definePlugin({
  name: "moonrake",
  displayName: "Moonrake",
  description:
    "Official Moonrake components for apps, databases, caches, queues, search, storage, and identity",
  version: "0.1.0-alpha.1",
  repository: "https://github.com/moonrakeproject/plugins",
  backend: {
    image: "ghcr.io/moonrakeproject/plugins-backend:0.1.0-alpha.1",
    port: 8080,
  },
  components,
  actions,
  panels,
  capabilities: ["component:read", "component:write", "jobs:run"],
});
