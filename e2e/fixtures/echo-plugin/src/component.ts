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
  workload: {
    kind: "stateless",
    image: "busybox:1.36",
    command: [
      "sh",
      "-c",
      "mkdir -p /tmp/www && printf 'echo:%s\\n' \"$GREETING\" > /tmp/www/index.html && exec httpd -f -p 8080 -h /tmp/www",
    ],
    ports: [{ name: "http", port: 8080 }],
    secrets: {
      token: { generate: "alphanumeric", length: 24 },
    },
    env: {
      GREETING:
        '{{ default "hello" (default .settings.greeting .settings.message) }}',
      UPSTREAM_URL: '{{ default "" .settings.upstreamUrl }}',
    },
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
      liveness: {
        httpGet: { path: "/", port: "http" },
        initialDelaySeconds: 2,
        periodSeconds: 5,
      },
    },
  },
  settings: echoSettings,
  outputs: {
    ECHO_HOST: {
      value: "{{ .service.host }}",
      description: "Cluster-internal DNS hostname for the echo service",
    },
    ECHO_PORT: {
      value: "{{ .service.port.http }}",
      description: "Service port for the echo responder",
    },
    ECHO_URL: {
      value: "http://{{ .outputs.ECHO_HOST }}:{{ .outputs.ECHO_PORT }}",
      description: "Cluster-internal HTTP URL for the echo responder",
    },
    ECHO_SECRET: {
      value: "{{ default .secrets.token .settings.secretToken }}",
      description: "Sensitive token secret for the echo component",
      sensitive: true,
    },
  },
});
