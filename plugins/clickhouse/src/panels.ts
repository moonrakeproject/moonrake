import { definePanels } from "@moonrake/plugin";
import type { actions } from "./actions/index.ts";
import type { components } from "./components/index.ts";

export const panels = definePanels<typeof components, typeof actions>([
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

export default panels;
