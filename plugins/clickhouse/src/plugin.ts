import { definePlugin } from "@moonrake/plugin";
import { execute, query, tableSizes } from "./actions/index.ts";
import { clickhouse } from "./component.ts";

export const plugin = definePlugin({
  name: "clickhouse",
  displayName: "ClickHouse",
  description:
    "Managed ClickHouse OLAP component with SQL Console and table storage analytics",
  version: "0.1.0",
  icon: "database",
  repository: "https://github.com/moonrakeproject/plugin-clickhouse",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-clickhouse:0.1.0",
    port: 8080,
  },
  components: {
    clickhouse,
  },
  actions: {
    query,
    execute,
    tableSizes,
  },
  permissions: [],
});

export default plugin;
