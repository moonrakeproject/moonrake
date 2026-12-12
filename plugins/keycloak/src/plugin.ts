import { definePlugin } from "@moonrake/plugin";
import {
  createClient,
  createRealm,
  createUser,
  deleteClient,
  deleteUser,
  listClients,
  listRealms,
  listUsers,
} from "./actions/index.ts";
import { keycloak } from "./component.ts";

export const plugin = definePlugin({
  name: "keycloak",
  displayName: "Keycloak",
  description:
    "Managed Keycloak identity and access management with realm, user, and client administration",
  version: "0.1.0",
  icon: "shield",
  repository: "https://github.com/moonrakeproject/plugin-keycloak",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-keycloak:0.1.0",
    port: 8080,
  },
  components: {
    keycloak,
  },
  actions: {
    listRealms,
    createRealm,
    listUsers,
    createUser,
    deleteUser,
    listClients,
    createClient,
    deleteClient,
  },
  permissions: [],
});

export default plugin;
