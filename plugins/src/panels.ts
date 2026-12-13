import { definePanels } from "@moonrake/plugin";
import type { actions } from "./actions/index.ts";
import type { components } from "./components/index.ts";

export const panels = definePanels<typeof components, typeof actions>([
  {
    id: "overview",
    title: "Overview",
    target: "app",
    visible: ({ can }) => can.app.runtime.status(),
    component: () => import("./panels/app/overview.tsx"),
  },
  {
    id: "deployments",
    title: "Deployments",
    target: "app",
    visible: ({ can }) => can.app.deployments.list(),
    component: () => import("./panels/app/deployments.tsx"),
  },
  {
    id: "database-sql-console",
    title: "SQL Console",
    target: "database",
    visible: ({ can }) => can.database.sql.query(),
    component: () => import("./panels/database/sql-console.tsx"),
  },
  {
    id: "database-tables",
    title: "Table Browser",
    target: "database",
    visible: ({ can }) => can.database.tables.list(),
    component: () => import("./panels/database/tables.tsx"),
  },
  {
    id: "keys",
    title: "Key Browser",
    target: "kv",
    visible: ({ can }) => can.kv.keys.scan(),
    component: () => import("./panels/kv/keys.tsx"),
  },
  {
    id: "streams",
    title: "Streams & Subjects",
    target: "nats",
    visible: ({ can }) => can.nats.streams.list(),
    component: () => import("./panels/nats/streams.tsx"),
  },
  {
    id: "clickhouse-sql-console",
    title: "SQL Console",
    icon: "terminal",
    target: "clickhouse",
    visible: ({ can }) => can.clickhouse.sql.query(),
    component: () => import("./panels/clickhouse/sql-console.tsx"),
  },
  {
    id: "clickhouse-tables",
    title: "Tables & Sizes",
    icon: "bar-chart",
    target: "clickhouse",
    visible: ({ can }) => can.clickhouse.tables.sizes(),
    component: () => import("./panels/clickhouse/tables.tsx"),
  },
  {
    id: "playground",
    title: "Search Playground",
    target: "meilisearch",
    visible: ({ can }) => can.meilisearch.indexes.list(),
    component: () => import("./panels/meilisearch/playground.tsx"),
  },
  {
    id: "buckets",
    title: "Bucket Browser",
    target: "object-storage",
    visible: ({ can }) => can.objectStorage.buckets.list(),
    component: () => import("./panels/object-storage/buckets.tsx"),
  },
  {
    id: "admin",
    title: "Realms, Users & Clients",
    icon: "users",
    target: "keycloak",
    visible: ({ can }) => can.keycloak.realms.list(),
    component: () => import("./panels/keycloak/admin.tsx"),
  },
]);

export default panels;
