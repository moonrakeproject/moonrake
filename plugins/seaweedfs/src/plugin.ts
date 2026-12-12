import { definePlugin } from "@moonrake/plugin";
import { actions } from "./actions/index.ts";
import { seaweedfs } from "./components/seaweedfs/index.ts";

export const plugin = definePlugin({
  name: "seaweedfs",
  displayName: "SeaweedFS",
  description:
    "Managed SeaweedFS S3-compatible object storage with streaming Bucket Browser",
  version: "0.1.0",
  repository: "https://github.com/moonrakeproject/plugin-seaweedfs",
  backend: {
    image: "ghcr.io/moonrakeproject/plugin-seaweedfs-backend:0.1.0",
    port: 8080,
  },
  components: { seaweedfs },
  actions,
  capabilities: [],
});

export default plugin;
