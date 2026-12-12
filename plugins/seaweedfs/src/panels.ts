import { definePanels } from "@moonrake/plugin";
import type plugin from "./plugin.ts";

export default definePanels<typeof plugin>([
  {
    id: "buckets",
    title: "Bucket Browser",
    target: "seaweedfs",
    visible: ({ can }) => can.listBuckets(),
    component: () => import("./panels/buckets.tsx"),
  },
]);
