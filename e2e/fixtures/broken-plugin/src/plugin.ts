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
  chart: "charts/broken",
  settings: brokenSettings,
  outputs: {
    BROKEN_HOST: {
      description: "Cluster-internal DNS hostname",
      source: "service:{{.instance}}:host",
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
  permissions: [],
});

export default plugin;
