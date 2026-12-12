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
import { useMemo, useState } from "react";
import { api } from "../../api.ts";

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
  const { component } = api.useComponent("clickhouse");
  const [includeSystem, setIncludeSystem] = useState(false);

  const tableSizesQuery = api.clickhouse.tables.sizes.useQuery({
    includeSystem,
  });

  const data = tableSizesQuery.data;
  const tables = data?.tables ?? [];
  type TableSizeRow = (typeof tables)[number];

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
            Active storage parts and compression breakdown for {component}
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
            isLoading={tableSizesQuery.isFetching}
            loadingLabel="Refreshing..."
            onAction={async () => {
              await tableSizesQuery.refetch();
            }}
          >
            Refresh
          </ActionButton>
        </div>
      </div>

      {tableSizesQuery.error && (
        <ErrorState
          title="Failed to load table sizes"
          error={tableSizesQuery.error}
          onRetry={() => {
            void tableSizesQuery.refetch();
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

      {!tableSizesQuery.error &&
      !tableSizesQuery.isLoading &&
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
          isLoading={tableSizesQuery.isLoading && tables.length === 0}
          pageSize={25}
          compact
        />
      )}
    </div>
  );
}
