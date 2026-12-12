import { defineComponent, PluginError } from "@moonrake/plugin";
import { z } from "zod";
import { type CreateRespClientArgs, RespError, resp } from "./resp.ts";

export const valkeySettings = z.object({
  version: z.enum(["8.1", "8.0", "7.2"]).default("8.1").meta({
    title: "Valkey Version",
    description: "Valkey container image major.minor version",
    widget: "select",
    group: "Engine",
  }),
  memoryMb: z.number().int().min(32).max(65536).default(256).meta({
    title: "Memory Limit",
    description: "Maximum memory limit in MiB",
    widget: "number",
    group: "Resources",
    unit: "MiB",
  }),
  maxmemoryPolicy: z
    .enum([
      "noeviction",
      "allkeys-lru",
      "volatile-lru",
      "allkeys-lfu",
      "volatile-lfu",
      "allkeys-random",
      "volatile-random",
      "volatile-ttl",
    ])
    .default("allkeys-lru")
    .meta({
      title: "Maxmemory Policy",
      description: "Eviction policy when maxmemory is reached",
      widget: "select",
      group: "Resources",
    }),
  persistence: z.enum(["none", "rdb", "aof"]).default("rdb").meta({
    title: "Persistence",
    description: "Data persistence mode",
    widget: "select",
    group: "Storage",
  }),
  storageSize: z
    .string()
    .default("1Gi")
    .meta({
      title: "Storage Size",
      description: "PersistentVolumeClaim size when persistence is enabled",
      examples: ["1Gi", "5Gi", "10Gi"],
      widget: "text",
      group: "Storage",
      placeholder: "1Gi",
    }),
  passwordSecretRef: z
    .string()
    .default("")
    .meta({
      title: "Password Secret Reference",
      description:
        "Optional existing Secret name (key: password) to use instead of auto-generating a password",
      examples: ["my-valkey-secret"],
      widget: "text",
      group: "Security",
      placeholder: "my-valkey-secret",
    }),
});

interface ConnectionFromContextArgs {
  readonly component: string;
  readonly namespace: string;
  readonly outputs: Readonly<Record<string, string>>;
}

function connectionFromContext(
  args: ConnectionFromContextArgs,
): CreateRespClientArgs {
  const host =
    args.outputs["VALKEY_HOST"] ||
    (args.component && args.namespace
      ? `${args.component}.${args.namespace}.svc`
      : "127.0.0.1");
  const rawPort = args.outputs["VALKEY_PORT"];
  const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : 6379;
  const port =
    Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 6379;
  const password = args.outputs["VALKEY_PASSWORD"] || undefined;
  return { host, port, password };
}

function isNetworkError(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("code" in err)) {
    return false;
  }
  const code = err.code;
  return (
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "ETIMEDOUT" ||
    code === "EHOSTUNREACH" ||
    code === "ECONNRESET"
  );
}

function mapRespError(err: unknown): never {
  if (err instanceof PluginError) {
    throw err;
  }
  if (err instanceof RespError) {
    const upper = err.message.toUpperCase();
    if (upper.includes("WRONGPASS") || upper.includes("NOAUTH")) {
      throw new PluginError("UNAUTHORIZED", err.message, { cause: err });
    }
    if (
      upper.includes("TIMED OUT") ||
      upper.includes("CLOSED") ||
      upper.includes("LOADING")
    ) {
      throw new PluginError("UNAVAILABLE", err.message, { cause: err });
    }
    throw new PluginError("BAD_REQUEST", err.message, { cause: err });
  }
  if (isNetworkError(err)) {
    const message =
      err instanceof Error ? err.message : "Unable to connect to Valkey";
    throw new PluginError("UNAVAILABLE", message, { cause: err });
  }
  throw err;
}

export const valkey = defineComponent({
  displayName: "Valkey",
  description: "Managed in-memory Valkey (Redis-compatible) data store",
  chart: "charts/valkey",
  settings: valkeySettings,
  outputs: {
    VALKEY_HOST: {
      description: "Cluster-internal DNS hostname for Valkey",
      source: "service:{{.instance}}:host",
    },
    VALKEY_PORT: {
      description: "TCP port for Valkey",
      source: "service:{{.instance}}:port",
    },
    VALKEY_PASSWORD: {
      description: "Authentication password for Valkey",
      sensitive: true,
      source: "secret:{{.instance}}-auth:password",
    },
    VALKEY_URL: {
      description: "Connection URI for Valkey clients",
      sensitive: true,
      source:
        "template:redis://:{{.outputs.VALKEY_PASSWORD}}@{{.outputs.VALKEY_HOST}}:{{.outputs.VALKEY_PORT}}",
    },
    REDIS_URL: {
      description: "Redis-compatible connection URI alias",
      sensitive: true,
      source:
        "template:redis://:{{.outputs.VALKEY_PASSWORD}}@{{.outputs.VALKEY_HOST}}:{{.outputs.VALKEY_PORT}}",
    },
  },
  use: async ({ ctx, next }) => {
    const conn = connectionFromContext({
      component: ctx.component,
      namespace: ctx.namespace,
      outputs: ctx.outputs,
    });
    let client: Awaited<ReturnType<typeof resp.createClient>> | undefined;
    try {
      client = await resp.getClientFactory()(conn);
      return await next({ valkey: client });
    } catch (err) {
      mapRespError(err);
    } finally {
      if (client !== undefined) {
        await client.close();
      }
    }
  },
});
