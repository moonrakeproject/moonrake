import { definePanels } from "@moonrake/plugin";
import type plugin from "./plugin.ts";

export default definePanels<typeof plugin>([
  {
    id: "streams",
    title: "Streams & Subjects",
    target: "nats",
    visible: ({ can }) => can.streams.list(),
    component: () => import("./panels/streams.tsx"),
  },
]);
