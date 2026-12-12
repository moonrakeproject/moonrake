import { definePanels } from "@moonrake/plugin";
import type plugin from "./plugin.ts";

export default definePanels<typeof plugin>([
  {
    id: "admin",
    title: "Realms, Users & Clients",
    icon: "users",
    target: "keycloak",
    visible: ({ can }) => can.realms.list(),
    component: () => import("./panels/admin.tsx"),
  },
]);
