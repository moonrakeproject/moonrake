import { definePanels } from "@moonrake/plugin";
import type plugin from "./plugin.ts";

export default definePanels<typeof plugin>([
  {
    id: "playground",
    title: "Search Playground",
    target: "meilisearch",
    visible: ({ can }) => can.indexes.list(),
    component: () => import("./panels/playground.tsx"),
  },
]);
