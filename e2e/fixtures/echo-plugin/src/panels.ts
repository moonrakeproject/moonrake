import { definePanels } from "@moonrake/plugin";
import type plugin from "./plugin.ts";

export default definePanels<typeof plugin>([
  {
    id: "console",
    title: "Echo Console",
    target: "echo",
    visible: ({ can }) => can.info(),
    component: () => import("./panels/console.tsx"),
  },
]);
