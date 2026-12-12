import { definePanels } from "@moonrake/plugin";
import type plugin from "./plugin.ts";

export default definePanels<typeof plugin>([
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
