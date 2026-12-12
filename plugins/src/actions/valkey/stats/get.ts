import { z } from "zod";
import { valkey } from "../../../components/valkey/index.ts";

function parseInfoMetrics(rawInfo: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of rawInfo.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const colon = line.indexOf(":");
    if (colon === -1) {
      continue;
    }
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    if (key.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

export const get = valkey.query
  .role("viewer")
  .displayName("Server Stats")
  .description(
    "Fetch Valkey server health, memory, client, and keyspace metrics",
  )
  .output(
    z.object({
      pong: z.string(),
      dbSize: z.number().int(),
      version: z.string(),
      uptimeSeconds: z.number().int(),
      connectedClients: z.number().int(),
      usedMemoryHuman: z.string(),
      maxmemoryHuman: z.string(),
      keyspaceHits: z.number().int(),
      keyspaceMisses: z.number().int(),
    }),
  )
  .handler(async ({ ctx }) => {
    const [pong, dbSize, rawInfo] = await Promise.all([
      ctx.redis.ping(),
      ctx.redis.dbsize(),
      ctx.redis.info(),
    ]);
    const info = parseInfoMetrics(rawInfo);
    const parseIntSafe = (val: string | undefined): number => {
      const parsed = val ? Number.parseInt(val, 10) : 0;
      return Number.isInteger(parsed) ? parsed : 0;
    };
    return {
      pong,
      dbSize,
      version: info["valkey_version"] ?? info["redis_version"] ?? "unknown",
      uptimeSeconds: parseIntSafe(info["uptime_in_seconds"]),
      connectedClients: parseIntSafe(info["connected_clients"]),
      usedMemoryHuman: info["used_memory_human"] ?? "0B",
      maxmemoryHuman: info["maxmemory_human"] ?? "unlimited",
      keyspaceHits: parseIntSafe(info["keyspace_hits"]),
      keyspaceMisses: parseIntSafe(info["keyspace_misses"]),
    };
  });
