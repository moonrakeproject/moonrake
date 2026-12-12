import { definePanels } from "@moonrake/plugin";
import type { actions } from "./actions/index.ts";
import type { components } from "./components/index.ts";

export default definePanels<typeof components, typeof actions>([
  {
    id: "overview",
    title: "Overview",
    target: "app",
    visible: ({ can }) => can.runtime.status(),
    component: () => import("./panels/overview.tsx"),
  },
  {
    id: "deployments",
    title: "Deployments",
    target: "app",
    visible: ({ can }) => can.deployments.list(),
    component: () => import("./panels/deployments.tsx"),
  },
]);
