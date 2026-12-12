import { definePlugin } from "@moonrake/plugin";
import { deploy, listDeployments, rollback } from "./actions/deployments.ts";
import { getStatus, scale } from "./actions/runtime.ts";
import { app } from "./component.ts";

export const plugin = definePlugin({
  name: "app",
  displayName: "App",
  description:
    "Deploy and operate containerized apps from container images or GitHub repositories",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-app",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-app:0.1.0",
    port: 8080,
  },
  components: {
    app,
  },
  actions: {
    getStatus,
    listDeployments,
    deploy,
    scale,
    rollback,
  },
  permissions: [
    {
      apiGroups: ["apps"],
      resources: ["deployments"],
      verbs: ["get", "list", "patch"],
    },
    {
      apiGroups: ["apps"],
      resources: ["replicasets"],
      verbs: ["get", "list"],
    },
    {
      apiGroups: [""],
      resources: ["pods"],
      verbs: ["get", "list"],
    },
    {
      apiGroups: ["moonrake.io"],
      resources: ["instances"],
      verbs: ["get", "list", "patch"],
    },
  ],
});

export default plugin;
