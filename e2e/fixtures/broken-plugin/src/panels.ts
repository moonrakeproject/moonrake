import { definePanels } from "@moonrake/plugin";
import type plugin from "./plugin.ts";

if (
  typeof window !== "undefined" &&
  window.location.search.includes("crashEntry=1")
) {
  throw new Error("Simulated broken plugin entry.js load crash");
}

export default definePanels<typeof plugin>([
  {
    id: "crash",
    title: "Crash Panel",
    target: "broken",
    component: () => import("./panels/crash.tsx"),
  },
]);
