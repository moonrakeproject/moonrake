import { definePanels } from "@moonrake/plugin";
import type { actions } from "./actions/index.ts";
import type { components } from "./components/index.ts";

export default definePanels<typeof components, typeof actions>([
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
