import { defineComponent } from "@moonrake/plugin";
import { settings } from "./settings.ts";

export const app = defineComponent({
  displayName: "App",
  description:
    "Containerized application deployed from a container registry image or GitHub repository",
  workload: {
    kind: "stateless",
    image: "{{ imageRef .settings.image .settings.tag }}",
    replicas: "{{ .settings.replicas }}",
    inheritEnvVars: true,
    ports: [{ name: "http", port: "{{ .settings.port }}" }],
    resources: {
      cpu: "{{ .settings.cpu }}",
      memory: "{{ .settings.memory }}",
    },
  },
  settings,
  outputs: {
    HOST: {
      description: "Cluster-internal DNS hostname for the app Service",
      value: "{{ .service.host }}",
    },
    PORT: {
      description: "Service port exposed by the application",
      value: "{{ .service.port.http }}",
    },
    INTERNAL_URL: {
      description: "In-cluster HTTP URL for service-to-service communication",
      value: "http://{{ .service.host }}:{{ .service.port.http }}",
    },
    URL: {
      description: "Primary HTTP URL for the application",
      value: "{{ .route.url }}",
    },
  },
});
