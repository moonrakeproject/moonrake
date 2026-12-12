import { z } from "zod";
import { clickhouseClient } from "../../clickhouse_client.ts";
import { clickhouse } from "../../component.ts";

const tableSizeSchema = z.object({
  database: z.string(),
  table: z.string(),
  rows: z.number(),
  bytes_on_disk: z.number(),
  data_uncompressed_bytes: z.number(),
  compression_ratio: z.number(),
  parts_count: z.number(),
});

export const tableSizes = clickhouse.query
  .role("viewer")
  .displayName("Table Sizes")
  .description(
    "Inspect active table storage sizes, compression ratios, and part counts from system.parts",
  )
  .input(
    z
      .object({
        database: z.string().optional().describe("Optional database filter"),
        includeSystem: z
          .boolean()
          .default(false)
          .describe("Include ClickHouse system databases"),
      })
      .optional(),
  )
  .output(
    z.object({
      tables: z.array(tableSizeSchema),
      totalBytesOnDisk: z.number(),
      totalUncompressedBytes: z.number(),
      totalRows: z.number(),
    }),
  )
  .handler(async ({ ctx, input }) =>
    clickhouseClient.getTableSizes({
      connection: ctx.connection,
      client: ctx.client,
      database: input?.database,
      includeSystem: input?.includeSystem ?? false,
      signal: ctx.signal,
    }),
  );
