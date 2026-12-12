import { z } from "zod";
import { clickhouse } from "../../../components/clickhouse/index.ts";

interface RawTableSizeRow {
  readonly database: string;
  readonly table: string;
  readonly rows: string | number;
  readonly bytes_on_disk: string | number;
  readonly data_uncompressed_bytes: string | number;
  readonly compression_ratio: string | number;
  readonly parts_count: string | number;
}

const tableSizeSchema = z.object({
  database: z.string(),
  table: z.string(),
  rows: z.number(),
  bytes_on_disk: z.number(),
  data_uncompressed_bytes: z.number(),
  compression_ratio: z.number(),
  parts_count: z.number(),
});

export const sizes = clickhouse.query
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
  .handler(async ({ ctx, input }) => {
    const dbFilter = input?.database?.trim();
    const filters = ["active = 1"];
    const queryParams: Record<string, string> = {};
    if (dbFilter && dbFilter.length > 0) {
      filters.push("database = {database:String}");
      queryParams["database"] = dbFilter;
    } else if (!input?.includeSystem) {
      filters.push(
        "database NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema')",
      );
    }

    const sql = [
      "SELECT",
      "  database,",
      "  table,",
      "  rows,",
      "  bytes_on_disk,",
      "  data_uncompressed_bytes,",
      "  if(bytes_on_disk > 0, round(data_uncompressed_bytes / bytes_on_disk, 2), 0) AS compression_ratio,",
      "  parts_count",
      "FROM (",
      "  SELECT",
      "    database,",
      "    table,",
      "    sum(rows) AS rows,",
      "    sum(bytes_on_disk) AS bytes_on_disk,",
      "    sum(data_uncompressed_bytes) AS data_uncompressed_bytes,",
      "    count() AS parts_count",
      "  FROM system.parts",
      `  WHERE ${filters.join(" AND ")}`,
      "  GROUP BY database, table",
      ")",
      "ORDER BY bytes_on_disk DESC",
    ].join("\n");

    const resultSet = await ctx.ch.query({
      query: sql,
      format: "JSON",
      query_params: queryParams,
      clickhouse_settings: { readonly: "1" },
      abort_signal: ctx.signal,
    });
    const payload = await resultSet.json<RawTableSizeRow>();
    const tables = payload.data.map((row) => ({
      database: String(row.database ?? ""),
      table: String(row.table ?? ""),
      rows: Number(row.rows) || 0,
      bytes_on_disk: Number(row.bytes_on_disk) || 0,
      data_uncompressed_bytes: Number(row.data_uncompressed_bytes) || 0,
      compression_ratio: Number(row.compression_ratio) || 0,
      parts_count: Number(row.parts_count) || 0,
    }));

    let totalBytesOnDisk = 0;
    let totalUncompressedBytes = 0;
    let totalRows = 0;
    for (const item of tables) {
      totalBytesOnDisk += item.bytes_on_disk;
      totalUncompressedBytes += item.data_uncompressed_bytes;
      totalRows += item.rows;
    }

    return {
      tables,
      totalBytesOnDisk,
      totalUncompressedBytes,
      totalRows,
    };
  });
