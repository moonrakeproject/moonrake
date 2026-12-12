import { definePanels } from "@moonrake/plugin";
import type plugin from "./plugin.ts";

export default definePanels<typeof plugin>([
  {
    id: "sql-console",
    title: "SQL Console",
    target: "postgres",
    visible: ({ can }) => can.sql.query(),
    component: () => import("./panels/sql-console.tsx"),
  },
  {
    id: "tables",
    title: "Table Browser",
    target: "postgres",
    visible: ({ can }) => can.tables.list(),
    component: () => import("./panels/tables.tsx"),
  },
]);
