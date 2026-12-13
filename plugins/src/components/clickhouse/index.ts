import {
  ClickHouseError,
  ClickHouseLogLevel,
  createClient,
} from "@clickhouse/client";
import { k8s } from "@moonrake/kubernetes";
import { defineComponent, PluginError, workload } from "@moonrake/plugin";
import {
  altinitySettings,
  clickhouseOperatorSettings,
  settings,
} from "./settings.ts";

function mapClickHouseError(err: unknown): PluginError {
  if (err instanceof PluginError) return err;
  if (err instanceof ClickHouseError) {
    if (
      err.code === "164" ||
      err.type === "READONLY" ||
      err.code === "497" ||
      err.type === "ACCESS_DENIED"
    ) {
      return new PluginError("FORBIDDEN", err.message, { cause: err });
    }
    if (err.code === "516" || err.type === "AUTHENTICATION_FAILED") {
      return new PluginError("UNAUTHORIZED", err.message, { cause: err });
    }
    if (err.code === "62" || err.type === "SYNTAX_ERROR") {
      return new PluginError("BAD_REQUEST", err.message, { cause: err });
    }
  }
  return PluginError.fromError(err);
}

export const clickhouse = defineComponent({
  displayName: "ClickHouse",
  icon: "database",
  description:
    "Column-oriented analytical database (OLAP) for real-time SQL queries",
  provision: [
    k8s.helm("oci://ghcr.io/clickhouse/clickhouse-cluster-helm", {
      id: "clickhouse-operator",
      displayName: "ClickHouse Operator (Official)",
      description:
        "Official ClickHouse & Keeper cluster deployed via the ClickHouse OCI Helm chart",
      version: "0.0.9",
      releaseName: "{{ .instance }}",
      crds: [
        { apiVersion: "clickhouse.com/v1alpha1", kind: "ClickHouseCluster" },
        { apiVersion: "clickhouse.com/v1alpha1", kind: "KeeperCluster" },
      ],
      secrets: {
        password: { generate: "alphanumeric", length: 32 },
      },
      podSelector: {
        "app.kubernetes.io/instance": "{{ .instance }}",
        "app.kubernetes.io/name": "clickhouse",
      },
      settings: clickhouseOperatorSettings,
      values: {
        imageTag: "{{ .settings.version }}-alpine",
        clickhouse: {
          meta: { name: "{{ .instance }}" },
          spec: {
            replicas: "{{ .settings.replicasCount }}",
            shards: "{{ .settings.shardsCount }}",
            settings: {
              defaultUserPassword: {
                passwordType: "password",
                secret: {
                  name: "{{ .instance }}-secrets",
                  key: "password",
                },
              },
            },
            dataVolumeClaimSpec: {
              accessModes: ["ReadWriteOnce"],
              resources: {
                requests: {
                  storage: "{{ .settings.storageSize }}",
                },
              },
            },
            containerTemplate: {
              resources: {
                requests: {
                  cpu: "{{ .settings.cpu }}",
                  memory: "{{ .settings.memory }}",
                },
                limits: {
                  cpu: "{{ .settings.cpu }}",
                  memory: "{{ .settings.memory }}",
                },
              },
            },
          },
        },
        keeper: {
          meta: { name: "{{ .instance }}" },
          spec: {
            replicas: "{{ .settings.keeperReplicas }}",
          },
        },
      },
      outputs: {
        CLICKHOUSE_HOST: {
          value: "{{ .instance }}.{{ .namespace }}.svc",
          description: "Cluster-internal DNS hostname for ClickHouse",
        },
        CLICKHOUSE_HTTP_PORT: {
          value: "8123",
          description: "ClickHouse HTTP interface port",
        },
        CLICKHOUSE_NATIVE_PORT: {
          value: "9000",
          description: "ClickHouse native TCP protocol port",
        },
        CLICKHOUSE_HTTP_URL: {
          value: "http://{{ .instance }}.{{ .namespace }}.svc:8123",
          description: "ClickHouse HTTP interface URL",
        },
      },
    }),
    k8s.manifests("./src/components/clickhouse/altinity-chi.yaml", {
      id: "altinity",
      displayName: "Altinity ClickHouse Operator",
      description:
        "Sharded and replicated ClickHouse cluster managed by the Altinity Kubernetes Operator",
      crds: [
        {
          apiVersion: "clickhouse.altinity.com/v1",
          kind: "ClickHouseInstallation",
        },
      ],
      secrets: {
        password: { generate: "alphanumeric", length: 32 },
      },
      podSelector: { "clickhouse.altinity.com/chi": "{{ .instance }}" },
      settings: altinitySettings,
      outputs: {
        CLICKHOUSE_HOST: {
          value: "clickhouse-{{ .instance }}.{{ .namespace }}.svc",
          description: "Cluster-internal DNS hostname for ClickHouse",
        },
        CLICKHOUSE_HTTP_PORT: {
          value: "8123",
          description: "ClickHouse HTTP interface port",
        },
        CLICKHOUSE_NATIVE_PORT: {
          value: "9000",
          description: "ClickHouse native TCP protocol port",
        },
        CLICKHOUSE_HTTP_URL: {
          value: "http://clickhouse-{{ .instance }}.{{ .namespace }}.svc:8123",
          description: "ClickHouse HTTP interface URL",
        },
      },
    }),
    workload({
      id: "standard",
      displayName: "Standard ClickHouse",
      description: "Single-instance ClickHouse container",
      kind: "stateful",
      image: "clickhouse/clickhouse-server:{{ .settings.version }}-alpine",
      ports: [
        { name: "http", port: 8123 },
        { name: "native", port: 9000 },
      ],
      secrets: {
        password: { generate: "alphanumeric", length: 32 },
      },
      env: {
        CLICKHOUSE_DB: "{{ .settings.database }}",
        CLICKHOUSE_USER: "{{ .settings.username }}",
        CLICKHOUSE_PASSWORD: "{{ .secrets.password }}",
        CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT: "1",
      },
      volumes: [
        {
          name: "data",
          mountPath: "/var/lib/clickhouse",
          size: "{{ .settings.storageSize }}",
        },
      ],
      resources: {
        cpu: "{{ .settings.cpu }}",
        memory: "{{ .settings.memory }}",
      },
      probes: {
        readiness: {
          httpGet: { path: "/ping", port: "http" },
        },
      },
      settings,
    }),
  ],
  settings,
  outputs: {
    CLICKHOUSE_HOST: {
      value: "{{ .service.host }}",
      description: "Cluster-internal DNS hostname for ClickHouse",
    },
    CLICKHOUSE_HTTP_PORT: {
      value: "{{ .service.port.http }}",
      description: "ClickHouse HTTP interface port",
    },
    CLICKHOUSE_NATIVE_PORT: {
      value: "{{ .service.port.native }}",
      description: "ClickHouse native TCP protocol port",
    },
    CLICKHOUSE_HTTP_URL: {
      value: "http://{{ .service.host }}:{{ .service.port.http }}",
      description: "ClickHouse HTTP interface URL",
    },
    CLICKHOUSE_DATABASE: {
      value: "{{ .settings.database }}",
      description: "Default ClickHouse database name",
    },
    CLICKHOUSE_USER: {
      value: "{{ .settings.username }}",
      description: "ClickHouse username",
    },
    CLICKHOUSE_PASSWORD: {
      value: "{{ .secrets.password }}",
      description: "ClickHouse user password",
      sensitive: true,
    },
  },
  use: async ({ ctx, next }) => {
    const port = ctx.outputs.CLICKHOUSE_HTTP_PORT?.trim() || "8123";
    const host = ctx.outputs.CLICKHOUSE_HOST?.trim() || ctx.serviceHost.trim();
    const url = ctx.outputs.CLICKHOUSE_HTTP_URL?.trim()
      ? new URL(ctx.outputs.CLICKHOUSE_HTTP_URL.trim()).origin
      : host.length > 0
        ? `http://${host}:${port}`
        : ctx.requireOutput("CLICKHOUSE_HOST");
    const ch = createClient({
      url,
      username: ctx.requireOutput("CLICKHOUSE_USER"),
      password: ctx.requireOutput("CLICKHOUSE_PASSWORD"),
      database:
        ctx.outputs.CLICKHOUSE_DATABASE?.trim() || ctx.settings.database,
      log: { level: ClickHouseLogLevel.OFF },
    });
    try {
      return await next({ ch });
    } catch (err) {
      throw mapClickHouseError(err);
    } finally {
      await ch.close();
    }
  },
});
