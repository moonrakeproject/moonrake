import { definePanels } from "@moonrake/plugin";
import type { actions } from "./actions/index.ts";
import type { components } from "./components/index.ts";

export const panels = definePanels<typeof components, typeof actions>([
  {
    id: "buckets",
    title: "Bucket Browser",
    target: "seaweedfs",
    visible: ({ can }) => can.buckets.list(),
    component: () => import("./panels/buckets.tsx"),
  },
]);

export default panels;
