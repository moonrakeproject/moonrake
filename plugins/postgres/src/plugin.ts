import { definePlugin } from "@moonrake/plugin";
import { createPostgresActions } from "./actions/index.ts";
import { postgres } from "./component.ts";
import type { PostgresMiddlewareArgs } from "./middleware.ts";

export type CreatePostgresPluginArgs = PostgresMiddlewareArgs;

function createPostgresPlugin(args: CreatePostgresPluginArgs = {}) {
  return definePlugin({
    name: "postgres",
    displayName: "PostgreSQL",
    description:
      "Managed PostgreSQL databases with SQL console, table browser, and Kubernetes pg_dump backup jobs",
    version: "0.1.0",
    repository: "https://github.com/moonrakeproject/plugin-postgres",
    backend: {
      image: "ghcr.io/moonrakeproject/plugin-postgres:0.1.0",
      port: 8080,
    },
    components: { postgres },
    actions: createPostgresActions(args),
    permissions: [
      {
        apiGroups: ["batch"],
        resources: ["jobs"],
        verbs: ["create", "get", "list", "watch"],
      },
    ],
  });
}

export const postgresPlugin = { create: createPostgresPlugin };
export const plugin = createPostgresPlugin();
export default plugin;
