import { definePanels } from "@moonrake/plugin";
import type { actions } from "./actions/index.ts";
import type { components } from "./components/index.ts";

export const panels = definePanels<typeof components, typeof actions>([
  {
    id: "playground",
    title: "Search Playground",
    target: "meilisearch",
    visible: ({ can }) => can.indexes.list(),
    component: () => import("./panels/playground.tsx"),
  },
]);

export default panels;
