import { PluginError, type PluginErrorCode } from "@moonrake/plugin";

export interface ClickHouseConnection {
  readonly baseUrl: string;
  readonly database: string;
  readonly username: string;
  readonly password: string;
}

export interface ResolveClickHouseConnectionArgs {
  readonly outputs: Readonly<Record<string, string>>;
  readonly settings: Readonly<Record<string, unknown>>;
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
  readonly sql: string;
  readonly database?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

export interface ClickHouseExecuteArgs {
  readonly connection: ClickHouseConnection;
  readonly sql: string;
  readonly database?: string;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

export interface ClickHouseTableSizesArgs {
  readonly connection: ClickHouseConnection;
  readonly database?: string;
  readonly includeSystem?: boolean;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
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

function hasFormatClause(sql: string): boolean {
  return /\bFORMAT\s+[A-Za-z0-9_]+\s*$/i.test(sql);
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
    const host = args.outputs["CLICKHOUSE_HOST"]?.trim() ?? "";
    const port = args.outputs["CLICKHOUSE_HTTP_PORT"]?.trim() || "8123";
    if (host.length > 0) {
      baseUrl = `http://${host}:${port}`;
    }
  }

  if (baseUrl.length === 0) {
    throw new PluginError(
      "PRECONDITION_FAILED",
      "ClickHouse connection not configured: missing CLICKHOUSE_URL or CLICKHOUSE_HOST output",
    );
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

function parseSummaryHeader(headerValue: string | null): ClickHouseStatistics {
  if (!headerValue) {
    return { elapsed: 0, rows_read: 0, bytes_read: 0 };
  }
  try {
    const parsed: unknown = JSON.parse(headerValue);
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

function parseJsonResult(
  rawBody: string,
  summaryHeader: string | null,
): ClickHouseQueryResult {
  const trimmed = rawBody.trim();
  if (trimmed.length === 0) {
    return {
      columns: [],
      rows: [],
      rowCount: 0,
      statistics: parseSummaryHeader(summaryHeader),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new PluginError(
      "INTERNAL",
      `Invalid JSON response from ClickHouse: ${message}`,
      { cause: err },
    );
  }

  if (!isPlainRecord(parsed)) {
    throw new PluginError(
      "INTERNAL",
      "Unexpected ClickHouse JSON payload: expected an object",
    );
  }

  const columns: ClickHouseColumn[] = [];
  const rawMeta = parsed["meta"];
  if (Array.isArray(rawMeta)) {
    for (const item of rawMeta) {
      if (isPlainRecord(item)) {
        columns.push({
          name: toStringValue(item["name"]),
          type: toStringValue(item["type"]),
        });
      }
    }
  }

  const rows: Record<string, unknown>[] = [];
  const rawData = parsed["data"];
  if (Array.isArray(rawData)) {
    for (const item of rawData) {
      if (isPlainRecord(item)) {
        rows.push(item);
      }
    }
  }

  const rawStats = parsed["statistics"];
  const statistics: ClickHouseStatistics = isPlainRecord(rawStats)
    ? {
        elapsed: toNumber(rawStats["elapsed"], 0),
        rows_read: toNumber(rawStats["rows_read"], 0),
        bytes_read: toNumber(rawStats["bytes_read"], 0),
      }
    : parseSummaryHeader(summaryHeader);

  const rowCount = toNumber(parsed["rows"], rows.length);

  return {
    columns,
    rows,
    rowCount,
    statistics,
  };
}

function mapHttpStatusToErrorCode(status: number): PluginErrorCode {
  if (status === 400) return "BAD_REQUEST";
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 502 || status === 503 || status === 504) return "UNAVAILABLE";
  return "INTERNAL";
}

function buildRequestHeaders(
  connection: ClickHouseConnection,
  database: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
    "X-ClickHouse-User": connection.username,
    "X-ClickHouse-Database": database,
  };
  if (connection.password.length > 0) {
    headers["X-ClickHouse-Key"] = connection.password;
  }
  return headers;
}

async function sendRequest(args: {
  readonly connection: ClickHouseConnection;
  readonly sql: string;
  readonly database?: string;
  readonly readonlyMode: boolean;
  readonly appendFormatJson: boolean;
  readonly maxResultRows?: number;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}): Promise<ClickHouseQueryResult> {
  const fetchImpl = args.fetchFn ?? fetch;
  const database = args.database?.trim() || args.connection.database;

  const url = new URL("/", args.connection.baseUrl);
  url.searchParams.set("database", database);
  url.searchParams.set("default_format", "JSON");
  if (args.readonlyMode) {
    url.searchParams.set("readonly", "1");
  }
  if (args.maxResultRows !== undefined) {
    url.searchParams.set("max_result_rows", String(args.maxResultRows));
    url.searchParams.set("result_overflow_mode", "break");
  }

  const cleanedSql = stripTrailingSemicolons(args.sql);
  const body =
    args.appendFormatJson && !hasFormatClause(cleanedSql)
      ? `${cleanedSql}\nFORMAT JSON`
      : cleanedSql;

  const response = await fetchImpl(url.toString(), {
    method: "POST",
    headers: buildRequestHeaders(args.connection, database),
    body,
    signal: args.signal,
  });

  const text = await response.text();
  if (!response.ok) {
    const detail = text.trim() || response.statusText || "Request failed";
    throw new PluginError(
      mapHttpStatusToErrorCode(response.status),
      `ClickHouse HTTP ${response.status}: ${detail}`,
    );
  }

  return parseJsonResult(text, response.headers.get("X-ClickHouse-Summary"));
}

async function query(
  args: ClickHouseQueryArgs,
): Promise<ClickHouseQueryResult> {
  return sendRequest({
    connection: args.connection,
    sql: args.sql,
    database: args.database,
    readonlyMode: true,
    appendFormatJson: true,
    maxResultRows: args.limit,
    signal: args.signal,
    fetchFn: args.fetchFn,
  });
}

async function execute(
  args: ClickHouseExecuteArgs,
): Promise<ClickHouseQueryResult> {
  return sendRequest({
    connection: args.connection,
    sql: args.sql,
    database: args.database,
    readonlyMode: false,
    appendFormatJson: false,
    signal: args.signal,
    fetchFn: args.fetchFn,
  });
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
    "  sum(rows) AS rows,",
    "  sum(bytes_on_disk) AS bytes_on_disk,",
    "  sum(data_uncompressed_bytes) AS data_uncompressed_bytes,",
    "  if(sum(bytes_on_disk) > 0, round(sum(data_uncompressed_bytes) / sum(bytes_on_disk), 2), 0) AS compression_ratio,",
    "  count() AS parts_count",
    "FROM system.parts",
    `WHERE ${filters.join(" AND ")}`,
    "GROUP BY database, table",
    "ORDER BY bytes_on_disk DESC",
  ].join("\n");

  const result = await query({
    connection: args.connection,
    sql,
    signal: args.signal,
    fetchFn: args.fetchFn,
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
  query,
  execute,
  getTableSizes,
};
