import { defineComponent } from "@moonrake/plugin";
import { z } from "zod";

export const echoSettings = z.object({
  greeting: z.string().default("hello").meta({
    title: "Greeting",
    description: "Greeting message returned by the echo responder",
    widget: "text",
    group: "General",
  }),
  secretToken: z.string().optional().meta({
    title: "Secret Token",
    description:
      "Optional write-only secret token stored in a Kubernetes Secret",
    format: "password",
    writeOnly: true,
    widget: "password",
    group: "Security",
  }),
  upstreamUrl: z.string().optional().meta({
    title: "Upstream URL",
    description: "Optional upstream service URL wired via varRef",
    varRef: true,
    widget: "text",
    group: "Wiring",
  }),
});

export const echo = defineComponent({
  displayName: "Echo",
  description:
    "Lightweight HTTP echo component for Moonrake platform E2E tests",
  chart: "charts/echo",
  settings: echoSettings,
  outputs: {
    ECHO_HOST: {
      description: "Cluster-internal DNS hostname for the echo service",
      source: "service:{{.instance}}:host",
    },
    ECHO_PORT: {
      description: "Service port for the echo responder",
      source: "service:{{.instance}}:port",
    },
    ECHO_URL: {
      description: "Cluster-internal HTTP URL for the echo responder",
      source: "template:http://{{.outputs.ECHO_HOST}}:{{.outputs.ECHO_PORT}}",
    },
    ECHO_SECRET: {
      description: "Sensitive token secret for the echo component",
      sensitive: true,
      source: "secret:{{.instance}}-secret:token",
    },
  },
});
