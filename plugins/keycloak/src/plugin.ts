import { definePlugin } from "@moonrake/plugin";
import { actions } from "./actions/index.ts";
import { components } from "./components/index.ts";
import { panels } from "./panels.ts";

export const plugin = definePlugin({
  name: "keycloak",
  displayName: "Keycloak",
  description:
    "Managed Keycloak identity and access management with realm, user, and client administration",
  version: "0.1.0",
  icon: "shield",
  repository: "https://github.com/moonrakeproject/plugin-keycloak",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-keycloak-backend:0.1.0",
    port: 8080,
  },
  components,
  actions,
  panels,
  capabilities: [],
});

export default plugin;
