import { definePlugin } from "@moonrake/plugin";
import { actions } from "./actions/index.ts";
import { components } from "./components/index.ts";
import { panels } from "./panels.ts";

export default definePlugin({
  name: "clickhouse",
  displayName: "ClickHouse",
  description:
    "Managed ClickHouse OLAP component with SQL Console and table storage analytics",
  version: "0.1.0-alpha.1",
  icon: "database",
  repository: "https://github.com/moonrakeproject/plugin-clickhouse",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-clickhouse-backend:0.1.0-alpha.1",
    port: 8080,
  },
  components,
  actions,
  panels,
  capabilities: [],
});
