import { definePlugin } from "@moonrake/plugin";
import { actions } from "./actions/index.ts";
import { components } from "./components/index.ts";
import { panels } from "./panels.ts";

export const plugin = definePlugin({
  name: "meilisearch",
  displayName: "Meilisearch",
  description:
    "Managed Meilisearch full-text search component with interactive Search Playground",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-meilisearch",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-meilisearch-backend:0.1.0",
    port: 8080,
  },
  components,
  actions,
  panels,
  capabilities: [],
});

export default plugin;
