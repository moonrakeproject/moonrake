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

function formatCellValue(value: unknown): string {
  if (value === null) return "NULL";
  if (value === undefined) return "";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = formatCellValue(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

function buildCsvContent(
  columns: readonly string[],
  rows: readonly Record<string, unknown>[],
): string {
  const header = columns.map((col) => escapeCsvCell(col)).join(",");
  const lines = rows.map((row) =>
    columns.map((col) => escapeCsvCell(row[col])).join(","),
  );
  return [header, ...lines].join("\r\n");
}

function downloadBlob(
  content: string,
  mimeType: string,
  fileName: string,
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export default function SqlConsolePanel() {
  const { component } = api.useComponent("database");
  const canExecuteWrite = api.database.sql.execute.useCan();

  const [sql, setSql] = useState(
    "SELECT table_schema, table_name\nFROM information_schema.tables\nWHERE table_schema NOT IN ('pg_catalog', 'information_schema')\nORDER BY table_schema, table_name\nLIMIT 50;",
  );
  const [submittedSql, setSubmittedSql] = useState<string | null>(null);
  const [lastMode, setLastMode] = useState<"read" | "write" | null>(null);

  const readQuery = api.database.sql.query.useQuery(
    { sql: submittedSql ?? "", readOnly: true, maxRows: 500 },
    { enabled: submittedSql !== null },
  );

  const executeMutation = api.database.sql.execute.useMutation();

  const activeResult =
    lastMode === "write" ? executeMutation.data : readQuery.data;
  const activeError =
    lastMode === "write" ? executeMutation.error : readQuery.error;
  const isTruncated = lastMode === "read" && Boolean(readQuery.data?.truncated);
  const isBusy = readQuery.isFetching || executeMutation.isPending;

  const runReadOnly = async (sqlText: string) => {
    const trimmed = sqlText.trim();
    if (!trimmed) return;
    setLastMode("read");
    if (submittedSql === trimmed) {
      await readQuery.refetch();
    } else {
      setSubmittedSql(trimmed);
    }
  };

  const runWriteSql = async () => {
    const trimmed = sql.trim();
    if (!trimmed || !canExecuteWrite) return;
    setLastMode("write");
    await executeMutation.mutateAsync({ sql: trimmed });
  };

  const tableColumns = useMemo<
    DataTableColumn<Record<string, unknown>>[]
  >(() => {
    const cols = activeResult?.columns ?? [];
    return cols.map((col) => ({
      id: col,
      header: col,
      sortable: true,
      accessor: (row) => row[col],
      cell: (row) => {
        const val = row[col];
        if (val === null) {
          return (
            <span className="font-mono text-muted-foreground/70 italic">
              NULL
            </span>
          );
        }
        return <span className="font-mono">{formatCellValue(val)}</span>;
      },
    }));
  }, [activeResult]);

  const handleExportCsv = () => {
    if (!activeResult || activeResult.columns.length === 0) return;
    const csv = buildCsvContent(activeResult.columns, activeResult.rows);
    downloadBlob(csv, "text/csv;charset=utf-8", `${component}-query.csv`);
  };

  const handleExportJson = () => {
    if (!activeResult) return;
    const json = `${JSON.stringify(activeResult.rows, null, 2)}\n`;
    downloadBlob(
      json,
      "application/json;charset=utf-8",
      `${component}-query.json`,
    );
  };

  return (
    <div className="flex h-full flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">SQL Console</h2>
          <StatusBadge tone="neutral" size="sm">
            {component}
          </StatusBadge>
          {lastMode === "read" && activeResult && (
            <StatusBadge tone="info" size="sm">
              READ ONLY
            </StatusBadge>
          )}
          {lastMode === "write" && activeResult && (
            <StatusBadge tone="warning" size="sm">
              WRITE
            </StatusBadge>
          )}
        </div>

        <div className="flex items-center gap-2">
          <ActionButton
            size="sm"
            isLoading={readQuery.isFetching}
            isDisabled={isBusy || sql.trim().length === 0}
            loadingLabel="Running..."
            onAction={() => runReadOnly(sql)}
          >
            Run Read-Only
          </ActionButton>

          <ActionButton
            size="sm"
            variant="destructive"
            isLoading={executeMutation.isPending}
            isDisabled={!canExecuteWrite || isBusy || sql.trim().length === 0}
            loadingLabel="Executing..."
            confirm={{
              title: "Execute mutating SQL",
              description:
                "This statement will run outside a read-only transaction and may modify or delete data.",
              confirmLabel: "Execute SQL",
            }}
            onAction={runWriteSql}
          >
            Execute Write
          </ActionButton>
        </div>
      </div>

      <CodeEditor
        value={sql}
        onChange={setSql}
        language="sql"
        minHeight="150px"
        maxHeight="280px"
        placeholder="Enter SQL query (Cmd/Ctrl+Enter to run read-only)..."
        ariaLabel="SQL query editor"
        onSubmit={(val) => {
          void runReadOnly(val);
        }}
      />

      {activeResult && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface/60 px-3 py-1.5 text-xs text-muted-foreground">
          <div className="flex flex-wrap items-center gap-3 tabular-nums">
            <StatusBadge tone="success" size="sm" dot>
              {activeResult.command || "OK"}
            </StatusBadge>
            <span>
              {activeResult.rowCount}{" "}
              {activeResult.rowCount === 1 ? "row" : "rows"}
            </span>
            <span>{activeResult.durationMs.toFixed(1)} ms</span>
            {isTruncated && (
              <StatusBadge tone="warning" size="sm">
                Truncated to {activeResult.rows.length} rows
              </StatusBadge>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              size="xs"
              variant="outline"
              isDisabled={activeResult.columns.length === 0}
              onPress={handleExportCsv}
            >
              Export CSV
            </Button>
            <Button
              size="xs"
              variant="outline"
              isDisabled={activeResult.rows.length === 0}
              onPress={handleExportJson}
            >
              Export JSON
            </Button>
          </div>
        </div>
      )}

      {activeError ? (
        <ErrorState
          compact
          title="Query failed"
          error={activeError}
          onRetry={() => {
            if (lastMode === "write" && canExecuteWrite) {
              void runWriteSql();
            } else {
              void runReadOnly(sql);
            }
          }}
        />
      ) : activeResult && activeResult.columns.length > 0 ? (
        <DataTable
          data={activeResult.rows}
          columns={tableColumns}
          searchable
          compact
          stickyHeader
          pageSize={50}
          className="min-h-0 flex-1"
          emptyTitle="Query returned 0 rows"
        />
      ) : activeResult ? (
        <EmptyState
          compact
          title={`${activeResult.command || "Statement"} completed`}
          description={`${activeResult.rowCount} rows affected in ${activeResult.durationMs.toFixed(1)} ms.`}
        />
      ) : (
        <EmptyState
          compact
          title="Ready to query"
          description="Write SQL above and press Run Read-Only (or Cmd/Ctrl+Enter) to inspect your PostgreSQL database."
        />
      )}
    </div>
  );
}
