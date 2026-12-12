import { definePanels } from "@moonrake/plugin";
import type { actions } from "./actions/index.ts";
import type { components } from "./components/index.ts";

export const panels = definePanels<typeof components, typeof actions>([
  {
    id: "admin",
    title: "Realms, Users & Clients",
    icon: "users",
    target: "keycloak",
    visible: ({ can }) => can.realms.list(),
    component: () => import("./panels/admin.tsx"),
  },
]);

export default panels;
