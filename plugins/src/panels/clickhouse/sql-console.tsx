import {
  ActionButton,
  Button,
  CodeEditor,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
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
  return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(2)} ${unit}`;
}

function formatElapsed(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0 ms";
  if (seconds < 1) return `${(seconds * 1000).toFixed(1)} ms`;
  return `${seconds.toFixed(3)} s`;
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

const DEFAULT_SQL = `SELECT
  database,
  name AS table,
  engine,
  total_rows,
  total_bytes
FROM system.tables
WHERE database NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema')
ORDER BY total_bytes DESC
LIMIT 50`;

export default function SqlConsolePanel() {
  const { component } = api.useComponent("clickhouse");
  const utils = api.useUtils();
  const canExecute = api.clickhouse.sql.execute.useCan();

  const [sql, setSql] = useState(DEFAULT_SQL);
  const [lastMode, setLastMode] = useState<"query" | "execute">("query");
  const [submittedQuery, setSubmittedQuery] = useState<{
    readonly sql: string;
    readonly limit: number;
  } | null>(null);
  const [cleared, setCleared] = useState(false);

  const queryResult = api.clickhouse.sql.query.useQuery(
    submittedQuery ?? { sql: "", limit: 1000 },
    { enabled: submittedQuery !== null },
  );
  const executeMutation = api.clickhouse.sql.execute.useMutation({
    onSuccess: () => {
      utils.clickhouse.tables.sizes.invalidate();
    },
  });

  const activeResult = cleared
    ? undefined
    : lastMode === "execute"
      ? executeMutation.data
      : queryResult.data;
  const activeError = cleared
    ? null
    : lastMode === "execute"
      ? executeMutation.error
      : queryResult.error;
  const isBusy = queryResult.isFetching || executeMutation.isPending;

  const columns = useMemo<readonly DataTableColumn<Record<string, unknown>>[]>(
    () =>
      (activeResult?.columns ?? []).map((col) => ({
        id: col.name,
        header: (
          <span className="inline-flex items-baseline gap-1.5">
            <span>{col.name}</span>
            {col.type && (
              <span className="font-mono text-[10px] font-normal text-muted-foreground/75">
                {col.type}
              </span>
            )}
          </span>
        ),
        accessor: (row) => row[col.name],
        sortable: true,
        cell: (row) => (
          <span className="font-mono text-xs">
            {formatCellValue(row[col.name])}
          </span>
        ),
      })),
    [activeResult?.columns],
  );

  const runReadOnly = async (sqlText: string) => {
    const trimmed = sqlText.trim();
    if (!trimmed) return;
    setCleared(false);
    setLastMode("query");
    const nextInput = { sql: trimmed, limit: 1000 };
    if (
      submittedQuery !== null &&
      submittedQuery.sql === nextInput.sql &&
      submittedQuery.limit === nextInput.limit
    ) {
      await queryResult.refetch();
    } else {
      setSubmittedQuery(nextInput);
    }
  };

  const runMutating = async (sqlText: string) => {
    const trimmed = sqlText.trim();
    if (!trimmed) return;
    setCleared(false);
    setLastMode("execute");
    try {
      await executeMutation.mutateAsync({ sql: trimmed });
    } catch {
      // Error state is surfaced via executeMutation.error.
    }
  };

  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">ClickHouse SQL Console</h2>
          <p className="text-xs text-muted-foreground">
            Run analytical queries against {component} (Cmd/Ctrl+Enter to run
            read-only)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {activeResult && (
            <>
              <StatusBadge tone="info" size="sm">
                {activeResult.statistics.rows_read.toLocaleString()} rows read
              </StatusBadge>
              <StatusBadge tone="neutral" size="sm">
                {formatBytes(activeResult.statistics.bytes_read)} read
              </StatusBadge>
              <StatusBadge tone="success" size="sm">
                {formatElapsed(activeResult.statistics.elapsed)}
              </StatusBadge>
            </>
          )}
        </div>
      </div>

      <CodeEditor
        value={sql}
        onChange={setSql}
        language="sql"
        minHeight={160}
        maxHeight={320}
        placeholder="SELECT 1"
        ariaLabel="ClickHouse SQL editor"
        onSubmit={(nextSql) => {
          void runReadOnly(nextSql);
        }}
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ActionButton
            isLoading={queryResult.isFetching}
            isDisabled={isBusy || sql.trim().length === 0}
            loadingLabel="Running..."
            onAction={() => runReadOnly(sql)}
          >
            Run Query (Read-Only)
          </ActionButton>

          {canExecute && (
            <ActionButton
              variant="outline"
              isLoading={executeMutation.isPending}
              isDisabled={isBusy || sql.trim().length === 0}
              loadingLabel="Executing..."
              confirm={{
                title: "Execute mutating SQL statement?",
                description:
                  "This executes the statement without readonly=1 and may modify schemas or data.",
                confirmLabel: "Execute",
              }}
              onAction={() => runMutating(sql)}
            >
              Execute Statement
            </ActionButton>
          )}
        </div>

        {activeResult && (
          <Button
            variant="ghost"
            size="sm"
            onPress={() => {
              setCleared(true);
              setSubmittedQuery(null);
              executeMutation.reset();
            }}
          >
            Clear Results
          </Button>
        )}
      </div>

      {activeError && (
        <ErrorState
          title="Query failed"
          error={activeError}
          onRetry={() => {
            if (lastMode === "execute") {
              void runMutating(sql);
            } else {
              void runReadOnly(sql);
            }
          }}
          compact
        />
      )}

      {!activeError && !activeResult && !isBusy && (
        <EmptyState
          title="No query executed yet"
          description="Write a ClickHouse SQL query above and press Run Query or Cmd/Ctrl+Enter."
          compact
        />
      )}

      {activeResult && columns.length > 0 && (
        <DataTable
          data={activeResult.rows}
          columns={columns}
          searchable
          searchPlaceholder="Filter result rows..."
          pageSize={25}
          compact
          stickyHeader
          emptyTitle="Query returned 0 rows"
          emptyDescription="The query succeeded without returning any rows."
        />
      )}

      {activeResult && columns.length === 0 && !activeError && (
        <div className="rounded-lg border border-border bg-card p-3 text-xs text-muted-foreground">
          Statement completed successfully ({activeResult.rowCount} rows,{" "}
          {formatElapsed(activeResult.statistics.elapsed)}).
        </div>
      )}
    </div>
  );
}
