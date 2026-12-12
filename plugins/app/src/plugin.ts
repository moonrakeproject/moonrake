import { definePlugin } from "@moonrake/plugin";
import { actions } from "./actions/index.ts";
import { components } from "./components/index.ts";
import panels from "./panels.ts";

export const plugin = definePlugin({
  name: "app",
  displayName: "App",
  description:
    "Deploy and operate containerized apps from container images or GitHub repositories",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-app",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-app-backend:0.1.0",
    port: 8080,
  },
  components,
  actions,
  panels,
  capabilities: ["component:read", "component:write"],
});

export default plugin;
