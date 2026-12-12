import { defineComponent, PluginError } from "@moonrake/plugin";
import { Redis } from "ioredis";
import { settings } from "./settings.ts";

export const valkey = defineComponent({
  displayName: "Valkey",
  icon: "zap",
  description: "Managed in-memory Valkey (Redis-compatible) data store",
  workload: {
    kind: "stateful",
    image: "valkey/valkey:{{ .settings.version }}-alpine",
    ports: [{ name: "valkey", port: 6379 }],
    secrets: {
      password: { generate: "alphanumeric", length: 32 },
    },
    args: [
      "valkey-server",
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
  },
  settings,
  outputs: {
    VALKEY_HOST: {
      description: "Cluster-internal DNS hostname for Valkey",
      value: "{{ .service.host }}",
    },
    VALKEY_PORT: {
      description: "TCP port for Valkey",
      value: "{{ .service.port.valkey }}",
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
        "redis://:{{ .secrets.password }}@{{ .service.host }}:{{ .service.port.valkey }}",
    },
    REDIS_URL: {
      description: "Redis-compatible connection URI alias",
      sensitive: true,
      value:
        "redis://:{{ .secrets.password }}@{{ .service.host }}:{{ .service.port.valkey }}",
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
