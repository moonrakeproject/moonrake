import { definePlugin } from "@moonrake/plugin";
import {
  addDocuments,
  createIndex,
  deleteDocument,
  getSettings,
  listIndexes,
  search,
} from "./actions/index.ts";
import { meilisearch } from "./component.ts";

export const plugin = definePlugin({
  name: "meilisearch",
  displayName: "Meilisearch",
  description:
    "Managed Meilisearch full-text search component with interactive Search Playground",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-meilisearch",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-meilisearch:0.1.0",
    port: 8080,
  },
  components: {
    meilisearch,
  },
  actions: {
    listIndexes,
    search,
    getSettings,
    addDocuments,
    deleteDocument,
    createIndex,
  },
});

export default plugin;
