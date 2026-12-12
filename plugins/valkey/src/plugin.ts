import { definePlugin } from "@moonrake/plugin";
import { deleteKey, getKey, scanKeys, setKey } from "./actions/keys.ts";
import { stats } from "./actions/stats.ts";
import { valkey } from "./component.ts";

export const plugin = definePlugin({
  name: "valkey",
  displayName: "Valkey",
  description:
    "Managed Valkey in-memory data store with interactive key browser",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-valkey",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-valkey:0.1.0",
    port: 8080,
  },
  components: {
    valkey,
  },
  actions: {
    scanKeys,
    getKey,
    setKey,
    deleteKey,
    stats,
  },
  permissions: [],
});

export default plugin;
