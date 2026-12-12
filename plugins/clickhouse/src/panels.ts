import { definePanels } from "@moonrake/plugin";
import type plugin from "./plugin.ts";

export default definePanels<typeof plugin>([
  {
    id: "sql-console",
    title: "SQL Console",
    icon: "terminal",
    target: "clickhouse",
    visible: ({ can }) => can.sql.query(),
    component: () => import("./panels/sql-console.tsx"),
  },
  {
    id: "tables",
    title: "Tables & Sizes",
    icon: "bar-chart",
    target: "clickhouse",
    visible: ({ can }) => can.tables.sizes(),
    component: () => import("./panels/tables.tsx"),
  },
]);
