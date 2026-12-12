import { useAction, useComponent } from "@moonrake/plugin/react";
import {
  ActionButton,
  BarChart,
  type ChartSeries,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  MetricCard,
  StatusBadge,
} from "@moonrake/ui";
import { useCallback, useEffect, useMemo, useState } from "react";

interface TableSizeRow {
  readonly database: string;
  readonly table: string;
  readonly rows: number;
  readonly bytes_on_disk: number;
  readonly data_uncompressed_bytes: number;
  readonly compression_ratio: number;
  readonly parts_count: number;
}

interface TableSizesResult {
  readonly tables: readonly TableSizeRow[];
  readonly totalBytesOnDisk: number;
  readonly totalUncompressedBytes: number;
  readonly totalRows: number;
}

interface TableSizesInput {
  readonly includeSystem: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toNumber(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function parseTableSizesResult(raw: unknown): TableSizesResult {
  if (!isPlainRecord(raw)) {
    return {
      tables: [],
      totalBytesOnDisk: 0,
      totalUncompressedBytes: 0,
      totalRows: 0,
    };
  }

  const tables: TableSizeRow[] = [];
  if (Array.isArray(raw["tables"])) {
    for (const item of raw["tables"]) {
      if (isPlainRecord(item)) {
        tables.push({
          database:
            typeof item["database"] === "string" ? item["database"] : "",
          table: typeof item["table"] === "string" ? item["table"] : "",
          rows: toNumber(item["rows"]),
          bytes_on_disk: toNumber(item["bytes_on_disk"]),
          data_uncompressed_bytes: toNumber(item["data_uncompressed_bytes"]),
          compression_ratio: toNumber(item["compression_ratio"]),
          parts_count: toNumber(item["parts_count"]),
        });
      }
    }
  }

  return {
    tables,
    totalBytesOnDisk: toNumber(raw["totalBytesOnDisk"]),
    totalUncompressedBytes: toNumber(raw["totalUncompressedBytes"]),
    totalRows: toNumber(raw["totalRows"]),
  };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const unit = units[idx] ?? "B";
  return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

export default function TablesPanel() {
  const { component } = useComponent();
  const [includeSystem, setIncludeSystem] = useState(false);

  const tableSizesAction = useAction<TableSizesInput, TableSizesResult>(
    "table-sizes",
    { parse: parseTableSizesResult },
  );

  const runAction = tableSizesAction.run;
  const loadTables = useCallback(
    async (withSystem: boolean) => {
      await runAction({ includeSystem: withSystem });
    },
    [runAction],
  );

  useEffect(() => {
    void loadTables(includeSystem);
  }, [includeSystem, loadTables]);

  const data = tableSizesAction.data;
  const tables = data?.tables ?? [];

  const overallRatio = useMemo(() => {
    if (!data || data.totalBytesOnDisk <= 0) return 0;
    return data.totalUncompressedBytes / data.totalBytesOnDisk;
  }, [data]);

  const chartSeries = useMemo<readonly ChartSeries[]>(() => {
    const topTables = tables.slice(0, 12);
    if (topTables.length === 0) return [];
    return [
      {
        id: "compressed",
        label: "Compressed (on disk)",
        color: "var(--chart-1)",
        data: topTables.map((row) => ({
          label: `${row.database}.${row.table}`,
          value: row.bytes_on_disk,
        })),
      },
      {
        id: "uncompressed",
        label: "Uncompressed",
        color: "var(--chart-2)",
        data: topTables.map((row) => ({
          label: `${row.database}.${row.table}`,
          value: row.data_uncompressed_bytes,
        })),
      },
    ];
  }, [tables]);

  const columns = useMemo<readonly DataTableColumn<TableSizeRow>[]>(
    () => [
      {
        id: "database",
        header: "Database",
        accessor: (row) => row.database,
        sortable: true,
        cell: (row) => <span className="font-mono">{row.database}</span>,
      },
      {
        id: "table",
        header: "Table",
        accessor: (row) => row.table,
        sortable: true,
        cell: (row) => (
          <span className="font-mono font-medium">{row.table}</span>
        ),
      },
      {
        id: "rows",
        header: "Rows",
        accessor: (row) => row.rows,
        sortable: true,
        align: "right",
        cell: (row) => (
          <span className="font-mono tabular-nums">
            {row.rows.toLocaleString()}
          </span>
        ),
      },
      {
        id: "bytes_on_disk",
        header: "Compressed",
        accessor: (row) => row.bytes_on_disk,
        sortable: true,
        align: "right",
        cell: (row) => (
          <span className="font-mono tabular-nums">
            {formatBytes(row.bytes_on_disk)}
          </span>
        ),
      },
      {
        id: "data_uncompressed_bytes",
        header: "Uncompressed",
        accessor: (row) => row.data_uncompressed_bytes,
        sortable: true,
        align: "right",
        cell: (row) => (
          <span className="font-mono tabular-nums">
            {formatBytes(row.data_uncompressed_bytes)}
          </span>
        ),
      },
      {
        id: "compression_ratio",
        header: "Ratio",
        accessor: (row) => row.compression_ratio,
        sortable: true,
        align: "right",
        cell: (row) => (
          <StatusBadge
            tone={row.compression_ratio >= 2 ? "success" : "neutral"}
            size="sm"
          >
            {row.compression_ratio.toFixed(2)}x
          </StatusBadge>
        ),
      },
      {
        id: "parts_count",
        header: "Parts",
        accessor: (row) => row.parts_count,
        sortable: true,
        align: "right",
        cell: (row) => (
          <span className="font-mono tabular-nums">{row.parts_count}</span>
        ),
      },
    ],
    [],
  );

  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">Tables &amp; Sizes</h2>
          <p className="text-xs text-muted-foreground">
            Active storage parts and compression breakdown for {component.name}
          </p>
        </div>

        <div className="flex items-center gap-3">
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={includeSystem}
              onChange={(e) => setIncludeSystem(e.target.checked)}
              className="size-3.5 cursor-pointer rounded border-border accent-primary"
            />
            Include system tables
          </label>
          <ActionButton
            variant="outline"
            size="sm"
            isLoading={tableSizesAction.isLoading}
            loadingLabel="Refreshing..."
            onAction={() => loadTables(includeSystem)}
          >
            Refresh
          </ActionButton>
        </div>
      </div>

      {tableSizesAction.error && (
        <ErrorState
          title="Failed to load table sizes"
          error={tableSizesAction.error}
          onRetry={() => {
            void loadTables(includeSystem);
          }}
          compact
        />
      )}

      {data && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <MetricCard
            label="Compressed (On Disk)"
            value={formatBytes(data.totalBytesOnDisk)}
            description={`${tables.length} active tables`}
          />
          <MetricCard
            label="Uncompressed Data"
            value={formatBytes(data.totalUncompressedBytes)}
            description={`${data.totalRows.toLocaleString()} total rows`}
          />
          <MetricCard
            label="Overall Compression"
            value={`${overallRatio.toFixed(2)}x`}
            description="Uncompressed / on-disk ratio"
          />
        </div>
      )}

      {chartSeries.length > 0 && (
        <div className="rounded-lg border border-border bg-card p-3">
          <div className="mb-2 text-xs font-medium text-muted-foreground">
            Compressed vs. Uncompressed Bytes (Top {Math.min(tables.length, 12)}{" "}
            Tables)
          </div>
          <BarChart
            data={chartSeries}
            height={220}
            valueFormatter={formatBytes}
            showLegend
          />
        </div>
      )}

      {!tableSizesAction.error &&
      !tableSizesAction.isLoading &&
      tables.length === 0 ? (
        <EmptyState
          title="No active table parts found"
          description="Create a table and insert rows, or enable 'Include system tables' to inspect ClickHouse internal tables."
          compact
        />
      ) : (
        <DataTable
          data={tables}
          columns={columns}
          getRowId={(row) => `${row.database}.${row.table}`}
          searchable
          searchPlaceholder="Filter tables..."
          defaultSort={{ columnId: "bytes_on_disk", direction: "desc" }}
          isLoading={tableSizesAction.isLoading && tables.length === 0}
          pageSize={25}
          compact
        />
      )}
    </div>
  );
}
