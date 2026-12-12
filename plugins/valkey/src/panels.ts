import { definePanels } from "@moonrake/plugin";
import type plugin from "./plugin.ts";

export default definePanels<typeof plugin>([
  {
    id: "keys",
    title: "Key Browser",
    target: "valkey",
    visible: ({ can }) => can.keys.scan(),
    component: () => import("./panels/keys.tsx"),
  },
]);
