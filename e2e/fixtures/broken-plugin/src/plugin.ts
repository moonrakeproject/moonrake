import { defineComponent, definePlugin } from "@moonrake/plugin";
import { z } from "zod";

const brokenSettings = z.object({
  label: z.string().default("broken").meta({
    title: "Label",
    description: "Display label for the fault-isolation fixture component",
    widget: "text",
    group: "General",
  }),
});

const broken = defineComponent({
  displayName: "Broken",
  description:
    "Fixture component whose UI panel throws to test fault isolation",
  workload: {
    kind: "stateless",
    image: "busybox:1.36",
    command: [
      "sh",
      "-c",
      "mkdir -p /tmp/www && printf 'ok\\n' > /tmp/www/index.html && exec httpd -f -p 8080 -h /tmp/www",
    ],
    ports: [{ name: "http", port: 8080 }],
    resources: {
      cpu: "10m",
      memory: "16Mi",
      memoryLimit: "64Mi",
    },
    probes: {
      readiness: {
        httpGet: { path: "/", port: "http" },
        initialDelaySeconds: 1,
        periodSeconds: 2,
      },
    },
  },
  settings: brokenSettings,
  outputs: {
    BROKEN_HOST: {
      value: "{{ .service.host }}",
      description: "Cluster-internal DNS hostname",
    },
  },
});

export const plugin = definePlugin({
  name: "broken",
  displayName: "Broken",
  description: "Browser fault-isolation fixture plugin",
  version: "1.0.0",
  components: {
    broken,
  },
  actions: {},
  capabilities: [],
});

export default plugin;
