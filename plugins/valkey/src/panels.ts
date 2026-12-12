import { definePanels } from "@moonrake/plugin";
import type { actions } from "./actions/index.ts";
import type { components } from "./components/index.ts";

export default definePanels<typeof components, typeof actions>([
  {
    id: "keys",
    title: "Key Browser",
    target: "valkey",
    visible: ({ can }) => can.keys.scan(),
    component: () => import("./panels/keys.tsx"),
  },
]);
