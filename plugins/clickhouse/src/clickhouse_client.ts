import {
  type ClickHouseClient,
  ClickHouseError,
  ClickHouseLogLevel,
  type ClickHouseSettings,
  type ClickHouseSummary,
  createClient,
} from "@clickhouse/client";
import { PluginError } from "@moonrake/plugin";

export interface ClickHouseConnection {
  readonly baseUrl: string;
  readonly database: string;
  readonly username: string;
  readonly password: string;
}

export interface ResolveClickHouseConnectionArgs {
  readonly outputs: Readonly<Record<string, string>>;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly serviceHost?: string;
  readonly requireOutput?: (key: "CLICKHOUSE_HOST") => string;
}

export interface ClickHouseColumn {
  readonly name: string;
  readonly type: string;
}

export interface ClickHouseStatistics {
  readonly elapsed: number;
  readonly rows_read: number;
  readonly bytes_read: number;
}

export interface ClickHouseQueryResult {
  readonly columns: ClickHouseColumn[];
  readonly rows: Record<string, unknown>[];
  readonly rowCount: number;
  readonly statistics: ClickHouseStatistics;
}

export interface ClickHouseTableSize {
  readonly database: string;
  readonly table: string;
  readonly rows: number;
  readonly bytes_on_disk: number;
  readonly data_uncompressed_bytes: number;
  readonly compression_ratio: number;
  readonly parts_count: number;
}

export interface ClickHouseTableSizesResult {
  readonly tables: ClickHouseTableSize[];
  readonly totalBytesOnDisk: number;
  readonly totalUncompressedBytes: number;
  readonly totalRows: number;
}

export interface ClickHouseQueryArgs {
  readonly connection: ClickHouseConnection;
  readonly client?: ClickHouseClient;
  readonly sql: string;
  readonly database?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface ClickHouseExecuteArgs {
  readonly connection: ClickHouseConnection;
  readonly client?: ClickHouseClient;
  readonly sql: string;
  readonly database?: string;
  readonly signal?: AbortSignal;
}

export interface ClickHouseTableSizesArgs {
  readonly connection: ClickHouseConnection;
  readonly client?: ClickHouseClient;
  readonly database?: string;
  readonly includeSystem?: boolean;
  readonly signal?: AbortSignal;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function toStringValue(value: unknown, fallback = ""): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return fallback;
}

function stripTrailingSemicolons(sql: string): string {
  return sql.trim().replace(/;+\s*$/, "");
}

function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return "";
  }
  try {
    const parsed = new URL(trimmed);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function resolveConnection(
  args: ResolveClickHouseConnectionArgs,
): ClickHouseConnection {
  const settingDb =
    typeof args.settings["database"] === "string"
      ? args.settings["database"]
      : undefined;
  const settingUser =
    typeof args.settings["username"] === "string"
      ? args.settings["username"]
      : undefined;

  const rawUrl = args.outputs["CLICKHOUSE_URL"] ?? "";
  let baseUrl = "";
  let urlUser = "";
  let urlPass = "";
  let urlDb = "";

  if (rawUrl.trim().length > 0) {
    try {
      const parsed = new URL(rawUrl);
      baseUrl = `${parsed.protocol}//${parsed.host}`;
      urlUser = decodeURIComponent(parsed.username);
      urlPass = decodeURIComponent(parsed.password);
      urlDb = parsed.pathname.replace(/^\/+/, "");
    } catch {
      baseUrl = normalizeBaseUrl(rawUrl);
    }
  }

  if (baseUrl.length === 0) {
    const host =
      args.outputs["CLICKHOUSE_HOST"]?.trim() ||
      args.serviceHost?.trim() ||
      (args.requireOutput ? args.requireOutput("CLICKHOUSE_HOST") : "");
    if (host.length === 0) {
      throw new PluginError(
        "PRECONDITION_FAILED",
        "ClickHouse connection not configured: missing CLICKHOUSE_URL or CLICKHOUSE_HOST output",
      );
    }
    const port = args.outputs["CLICKHOUSE_HTTP_PORT"]?.trim() || "8123";
    baseUrl = `http://${host}:${port}`;
  }

  const database =
    args.outputs["CLICKHOUSE_DATABASE"]?.trim() ||
    urlDb ||
    settingDb ||
    "default";
  const username =
    args.outputs["CLICKHOUSE_USER"]?.trim() ||
    urlUser ||
    settingUser ||
    "default";
  const password = args.outputs["CLICKHOUSE_PASSWORD"] ?? urlPass ?? "";

  return {
    baseUrl,
    database,
    username,
    password,
  };
}

function createSdkClient(connection: ClickHouseConnection): ClickHouseClient {
  return createClient({
    url: connection.baseUrl,
    username: connection.username,
    password: connection.password,
    database: connection.database,
    log: { level: ClickHouseLogLevel.OFF },
  });
}

function mapClickHouseError(err: unknown): PluginError {
  if (err instanceof PluginError) {
    return err;
  }
  if (err instanceof ClickHouseError) {
    const code = err.code;
    const type = err.type ?? "";
    if (
      code === "164" ||
      type === "READONLY" ||
      code === "497" ||
      type === "ACCESS_DENIED"
    ) {
      return new PluginError("FORBIDDEN", err.message, { cause: err });
    }
    if (code === "516" || type === "AUTHENTICATION_FAILED") {
      return new PluginError("UNAUTHORIZED", err.message, { cause: err });
    }
    if (
      code === "60" ||
      code === "81" ||
      type === "UNKNOWN_TABLE" ||
      type === "UNKNOWN_DATABASE"
    ) {
      return new PluginError("NOT_FOUND", err.message, { cause: err });
    }
    if (
      code === "57" ||
      code === "82" ||
      type === "TABLE_ALREADY_EXISTS" ||
      type === "DATABASE_ALREADY_EXISTS"
    ) {
      return new PluginError("CONFLICT", err.message, { cause: err });
    }
    if (
      code === "159" ||
      code === "202" ||
      type === "TIMEOUT_EXCEEDED" ||
      type === "TOO_MANY_SIMULTANEOUS_QUERIES"
    ) {
      return new PluginError("UNAVAILABLE", err.message, { cause: err });
    }
    return new PluginError("BAD_REQUEST", err.message, { cause: err });
  }
  return PluginError.fromError(err, "ClickHouse request failed");
}

function summaryToStatistics(
  summary: ClickHouseSummary | undefined,
): ClickHouseStatistics {
  if (!summary) {
    return { elapsed: 0, rows_read: 0, bytes_read: 0 };
  }
  const elapsedNs = toNumber(summary.elapsed_ns, 0);
  return {
    elapsed: elapsedNs > 0 ? elapsedNs / 1_000_000_000 : 0,
    rows_read: toNumber(summary.read_rows, 0),
    bytes_read: toNumber(summary.read_bytes, 0),
  };
}

function parseSummaryHeader(
  headerValue: string | string[] | undefined,
): ClickHouseStatistics {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw) {
    return { elapsed: 0, rows_read: 0, bytes_read: 0 };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) {
      return { elapsed: 0, rows_read: 0, bytes_read: 0 };
    }
    const elapsedNs = toNumber(parsed["elapsed_ns"], 0);
    return {
      elapsed: elapsedNs > 0 ? elapsedNs / 1_000_000_000 : 0,
      rows_read: toNumber(parsed["read_rows"], 0),
      bytes_read: toNumber(parsed["read_bytes"], 0),
    };
  } catch {
    return { elapsed: 0, rows_read: 0, bytes_read: 0 };
  }
}

async function withClient<T>(
  args: {
    readonly client?: ClickHouseClient;
    readonly connection: ClickHouseConnection;
    readonly database?: string;
  },
  fn: (client: ClickHouseClient) => Promise<T>,
): Promise<T> {
  const targetDatabase = args.database?.trim() || args.connection.database;
  if (
    args.client !== undefined &&
    targetDatabase === args.connection.database
  ) {
    return await fn(args.client);
  }
  const scopedClient = createSdkClient({
    ...args.connection,
    database: targetDatabase,
  });
  try {
    return await fn(scopedClient);
  } finally {
    await scopedClient.close();
  }
}

async function query(
  args: ClickHouseQueryArgs,
): Promise<ClickHouseQueryResult> {
  const cleanedSql = stripTrailingSemicolons(args.sql);
  const clickhouseSettings: ClickHouseSettings = {
    readonly: "1",
    ...(args.limit !== undefined
      ? {
          max_result_rows: String(args.limit),
          result_overflow_mode: "break",
        }
      : {}),
  };

  try {
    return await withClient(
      {
        client: args.client,
        connection: args.connection,
        database: args.database,
      },
      async (client) => {
        const resultSet = await client.query({
          query: cleanedSql,
          format: "JSON",
          clickhouse_settings: clickhouseSettings,
          abort_signal: args.signal,
        });
        const payload = await resultSet.json<Record<string, unknown>>();

        const columns: ClickHouseColumn[] = (payload.meta ?? []).map(
          (item) => ({
            name: toStringValue(item.name),
            type: toStringValue(item.type),
          }),
        );
        const rows: Record<string, unknown>[] = Array.isArray(payload.data)
          ? payload.data.filter(isPlainRecord)
          : [];
        const statistics: ClickHouseStatistics = payload.statistics
          ? {
              elapsed: toNumber(payload.statistics.elapsed, 0),
              rows_read: toNumber(payload.statistics.rows_read, 0),
              bytes_read: toNumber(payload.statistics.bytes_read, 0),
            }
          : parseSummaryHeader(
              resultSet.response_headers["x-clickhouse-summary"],
            );
        const rowCount = toNumber(payload.rows, rows.length);

        return {
          columns,
          rows,
          rowCount,
          statistics,
        };
      },
    );
  } catch (err) {
    throw mapClickHouseError(err);
  }
}

async function execute(
  args: ClickHouseExecuteArgs,
): Promise<ClickHouseQueryResult> {
  const cleanedSql = stripTrailingSemicolons(args.sql);

  try {
    return await withClient(
      {
        client: args.client,
        connection: args.connection,
        database: args.database,
      },
      async (client) => {
        const result = await client.command({
          query: cleanedSql,
          abort_signal: args.signal,
        });
        return {
          columns: [],
          rows: [],
          rowCount: 0,
          statistics: summaryToStatistics(result.summary),
        };
      },
    );
  } catch (err) {
    throw mapClickHouseError(err);
  }
}

function escapeSqlLiteral(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

async function getTableSizes(
  args: ClickHouseTableSizesArgs,
): Promise<ClickHouseTableSizesResult> {
  const filters: string[] = ["active = 1"];
  const dbFilter = args.database?.trim();
  if (dbFilter && dbFilter.length > 0) {
    filters.push(`database = ${escapeSqlLiteral(dbFilter)}`);
  } else if (!args.includeSystem) {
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

  const result = await query({
    client: args.client,
    connection: args.connection,
    sql,
    signal: args.signal,
  });

  const tables: ClickHouseTableSize[] = result.rows.map((row) => ({
    database: toStringValue(row["database"]),
    table: toStringValue(row["table"]),
    rows: toNumber(row["rows"], 0),
    bytes_on_disk: toNumber(row["bytes_on_disk"], 0),
    data_uncompressed_bytes: toNumber(row["data_uncompressed_bytes"], 0),
    compression_ratio: toNumber(row["compression_ratio"], 0),
    parts_count: toNumber(row["parts_count"], 0),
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
}

export const clickhouseClient = {
  resolveConnection,
  createClient: createSdkClient,
  mapError: mapClickHouseError,
  query,
  execute,
  getTableSizes,
};
