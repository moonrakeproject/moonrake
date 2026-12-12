import { useAction, useCanAction, useComponent } from "@moonrake/plugin/react";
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

interface QueryColumn {
  readonly name: string;
  readonly type: string;
}

interface QueryStatistics {
  readonly elapsed: number;
  readonly rows_read: number;
  readonly bytes_read: number;
}

interface QueryResult {
  readonly columns: readonly QueryColumn[];
  readonly rows: readonly Record<string, unknown>[];
  readonly rowCount: number;
  readonly statistics: QueryStatistics;
}

interface QueryInput {
  readonly sql: string;
  readonly limit?: number;
}

interface ExecuteInput {
  readonly sql: string;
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

function parseQueryResult(raw: unknown): QueryResult {
  if (!isPlainRecord(raw)) {
    return {
      columns: [],
      rows: [],
      rowCount: 0,
      statistics: { elapsed: 0, rows_read: 0, bytes_read: 0 },
    };
  }

  const columns: QueryColumn[] = [];
  if (Array.isArray(raw["columns"])) {
    for (const item of raw["columns"]) {
      if (isPlainRecord(item)) {
        columns.push({
          name: typeof item["name"] === "string" ? item["name"] : "",
          type: typeof item["type"] === "string" ? item["type"] : "",
        });
      }
    }
  }

  const rows: Record<string, unknown>[] = [];
  if (Array.isArray(raw["rows"])) {
    for (const item of raw["rows"]) {
      if (isPlainRecord(item)) {
        rows.push(item);
      }
    }
  }

  const rawStats = raw["statistics"];
  const statistics: QueryStatistics = isPlainRecord(rawStats)
    ? {
        elapsed: toNumber(rawStats["elapsed"]),
        rows_read: toNumber(rawStats["rows_read"]),
        bytes_read: toNumber(rawStats["bytes_read"]),
      }
    : { elapsed: 0, rows_read: 0, bytes_read: 0 };

  return {
    columns,
    rows,
    rowCount: toNumber(raw["rowCount"]) || rows.length,
    statistics,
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
  const { component } = useComponent();
  const canExecute = useCanAction("execute");

  const [sql, setSql] = useState(DEFAULT_SQL);
  const [lastMode, setLastMode] = useState<"query" | "execute">("query");

  const queryAction = useAction<QueryInput, QueryResult>("query", {
    parse: parseQueryResult,
  });
  const executeAction = useAction<ExecuteInput, QueryResult>("execute", {
    parse: parseQueryResult,
  });

  const activeResult =
    lastMode === "execute" ? executeAction.data : queryAction.data;
  const activeError =
    lastMode === "execute" ? executeAction.error : queryAction.error;
  const isBusy = queryAction.isLoading || executeAction.isLoading;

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
    setLastMode("query");
    await queryAction.run({ sql: trimmed, limit: 1000 });
  };

  const runMutating = async (sqlText: string) => {
    const trimmed = sqlText.trim();
    if (!trimmed) return;
    setLastMode("execute");
    await executeAction.run({ sql: trimmed });
  };

  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">ClickHouse SQL Console</h2>
          <p className="text-xs text-muted-foreground">
            Run analytical queries against {component.name} (Cmd/Ctrl+Enter to
            run read-only)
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
            isLoading={queryAction.isLoading}
            isDisabled={isBusy || sql.trim().length === 0}
            loadingLabel="Running..."
            onAction={() => runReadOnly(sql)}
          >
            Run Query (Read-Only)
          </ActionButton>

          {canExecute && (
            <ActionButton
              variant="outline"
              isLoading={executeAction.isLoading}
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
              queryAction.reset();
              executeAction.reset();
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
