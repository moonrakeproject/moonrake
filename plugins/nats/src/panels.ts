import { definePanels } from "@moonrake/plugin";
import type { actions } from "./actions/index.ts";
import type { components } from "./components/index.ts";

export default definePanels<typeof components, typeof actions>([
  {
    id: "streams",
    title: "Streams & Subjects",
    target: "nats",
    visible: ({ can }) => can.streams.list(),
    component: () => import("./panels/streams.tsx"),
  },
]);
