import { definePlugin } from "@moonrake/plugin";
import { actions } from "./actions/index.ts";
import { postgres } from "./components/postgres/index.ts";

export const plugin = definePlugin({
  name: "postgres",
  displayName: "PostgreSQL",
  description:
    "Managed PostgreSQL databases with SQL console, table browser, and pg_dump backup jobs",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-postgres",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-postgres-backend:0.1.0",
    port: 8080,
  },
  components: { postgres },
  actions,
  capabilities: ["jobs:run"],
});

export default plugin;
