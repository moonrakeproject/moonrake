import { k8s } from "@moonrake/kubernetes";
import {
  defineComponent,
  PluginError,
  resource,
  workload,
} from "@moonrake/plugin";
import { Redis } from "ioredis";
import {
  redisOperatorSettings,
  redisSettings,
  settings,
  valkeyHelmSettings,
} from "./settings.ts";

export const kv = defineComponent({
  displayName: "Key-Value",
  icon: "zap",
  description: "Managed in-memory Redis-compatible key-value store",
  provision: [
    k8s.helm("valkey", {
      id: "valkey-helm",
      displayName: "Valkey Helm Chart (Official)",
      description:
        "Official Valkey Kubernetes Helm chart (valkey-io/valkey-helm)",
      repo: "https://valkey.io/valkey-helm/",
      version: "1.1.1",
      releaseName: "{{ .instance }}",
      secrets: {
        password: { generate: "alphanumeric", length: 32 },
      },
      podSelector: {
        "app.kubernetes.io/instance": "{{ .instance }}",
        "app.kubernetes.io/name": "valkey",
      },
      settings: valkeyHelmSettings,
      values: {
        fullnameOverride: "{{ .instance }}",
        serviceAccount: { create: false },
        image: {
          tag: "{{ .settings.version }}-alpine",
        },
        auth: {
          enabled: true,
          usersExistingSecret: "{{ .instance }}-secrets",
          aclUsers: {
            default: {
              permissions: "~* &* +@all",
              passwordKey: "password",
            },
          },
        },
        persistence: {
          enabled: true,
          size: "{{ .settings.storageSize }}",
        },
        extraConfig:
          "maxmemory {{ .settings.memoryMb }}mb\nmaxmemory-policy {{ .settings.maxmemoryPolicy }}\n",
      },
      outputs: {
        VALKEY_HOST: {
          description: "Cluster-internal DNS hostname for Valkey",
          value: "{{ .instance }}.{{ .namespace }}.svc",
        },
        VALKEY_PORT: {
          description: "TCP port for Valkey",
          value: "6379",
        },
        VALKEY_PASSWORD: {
          description: "Authentication password for Valkey",
          sensitive: true,
          value: "{{ .secrets.password }}",
        },
        VALKEY_URL: {
          description: "Connection URI for Valkey clients",
          sensitive: true,
          value:
            "redis://:{{ .secrets.password }}@{{ .instance }}.{{ .namespace }}.svc:6379",
        },
        REDIS_URL: {
          description: "Redis-compatible connection URI alias",
          sensitive: true,
          value:
            "redis://:{{ .secrets.password }}@{{ .instance }}.{{ .namespace }}.svc:6379",
        },
      },
    }),
    k8s.manifests("./src/components/kv/redis-operator.yaml", {
      id: "redis-operator",
      displayName: "Redis Operator (HA)",
      description:
        "Replicated Redis cluster managed by the OT-Container-Kit Redis Operator",
      crds: [
        {
          apiVersion: "redis.redis.opstreelabs.in/v1beta2",
          kind: "RedisReplication",
        },
      ],
      secrets: {
        password: { generate: "alphanumeric", length: 32 },
      },
      podSelector: { app: "{{ .instance }}" },
      settings: redisOperatorSettings,
      outputs: {
        VALKEY_HOST: {
          description: "Primary Service DNS hostname for Redis Operator",
          value: "{{ .instance }}.{{ .namespace }}.svc",
        },
        VALKEY_PORT: {
          description: "TCP port for Redis",
          value: "6379",
        },
        VALKEY_PASSWORD: {
          description: "Authentication password for Redis",
          sensitive: true,
          value: "{{ .secrets.password }}",
        },
        VALKEY_URL: {
          description: "Connection URI for Redis clients",
          sensitive: true,
          value:
            "redis://:{{ .secrets.password }}@{{ .instance }}.{{ .namespace }}.svc:6379",
        },
        REDIS_URL: {
          description: "Redis connection URI",
          sensitive: true,
          value:
            "redis://:{{ .secrets.password }}@{{ .instance }}.{{ .namespace }}.svc:6379",
        },
      },
    }),
    resource.kv({
      id: "core",
      displayName: "Valkey (Standard)",
      description: "Managed Valkey (Redis-compatible) in-memory store",
      version: "{{ .settings.version }}",
      memoryMb: "{{ .settings.memoryMb }}",
      maxmemoryPolicy: "{{ .settings.maxmemoryPolicy }}",
      persistence: "{{ .settings.persistence }}",
      storageSize: "{{ .settings.storageSize }}",
      settings,
    }),
    workload({
      id: "redis",
      displayName: "Redis (Standard)",
      description: "Official Redis container with Redis-specific versions",
      kind: "stateful",
      image: "redis:{{ .settings.version }}-alpine",
      ports: [{ name: "valkey", port: 6379 }],
      secrets: {
        password: { generate: "alphanumeric", length: 32 },
      },
      args: [
        "redis-server",
        "--requirepass",
        "{{ .secrets.password }}",
        "--maxmemory",
        "{{ .settings.memoryMb }}mb",
        "--maxmemory-policy",
        "{{ .settings.maxmemoryPolicy }}",
        { when: '.persistence == "rdb"', value: ["--save", "60", "1"] },
        { when: '.persistence == "aof"', value: ["--appendonly", "yes"] },
        { when: '.persistence == "none"', value: ["--save", ""] },
      ],
      volumes: [
        {
          name: "data",
          mountPath: "/data",
          size: "{{ .settings.storageSize }}",
          when: '.persistence != "none"',
        },
      ],
      probes: {
        readiness: {
          tcpSocket: { port: "valkey" },
        },
      },
      settings: redisSettings,
      outputs: {
        VALKEY_HOST: {
          description: "Cluster-internal DNS hostname for Redis",
          value: "{{ .service.host }}",
        },
        VALKEY_PORT: {
          description: "TCP port for Redis",
          value: "{{ .service.port.valkey }}",
        },
        VALKEY_PASSWORD: {
          description: "Authentication password for Redis",
          sensitive: true,
          value: "{{ .secrets.password }}",
        },
        VALKEY_URL: {
          description: "Connection URI for Redis clients",
          sensitive: true,
          value:
            "redis://:{{ .secrets.password }}@{{ .service.host }}:{{ .service.port.valkey }}",
        },
        REDIS_URL: {
          description: "Redis connection URI",
          sensitive: true,
          value:
            "redis://:{{ .secrets.password }}@{{ .service.host }}:{{ .service.port.valkey }}",
        },
      },
    }),
  ],
  settings,
  outputs: {
    VALKEY_HOST: {
      description: "Cluster-internal DNS hostname for Valkey",
      value: "{{ .resource.host }}",
    },
    VALKEY_PORT: {
      description: "TCP port for Valkey",
      value: "{{ .resource.port }}",
    },
    VALKEY_PASSWORD: {
      description: "Authentication password for Valkey",
      sensitive: true,
      value: "{{ .resource.password }}",
    },
    VALKEY_URL: {
      description: "Connection URI for Valkey clients",
      sensitive: true,
      value: "{{ .resource.url }}",
    },
    REDIS_URL: {
      description: "Redis-compatible connection URI alias",
      sensitive: true,
      value: "{{ .resource.url }}",
    },
  },
  use: async ({ ctx, next }) => {
    const host = ctx.outputs.VALKEY_HOST || ctx.serviceHost || "127.0.0.1";
    const parsedPort = Number.parseInt(ctx.outputs.VALKEY_PORT ?? "", 10);
    const port =
      Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 6379;
    const password = ctx.outputs.VALKEY_PASSWORD || undefined;
    const redis = new Redis({
      host,
      port,
      password,
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 5000,
      commandTimeout: 10000,
      retryStrategy: () => null,
    });
    let connectError: unknown;
    redis.on("error", (err) => {
      if (connectError === undefined) {
        connectError = err;
      }
    });
    try {
      await redis.connect();
      connectError = undefined;
      return await next({ redis });
    } catch (err) {
      throw PluginError.fromError(connectError ?? err);
    } finally {
      await redis.quit().catch(() => redis.disconnect());
    }
  },
});
