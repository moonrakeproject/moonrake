import { useAction, useCanAction, useComponent } from "@moonrake/plugin/react";
import {
  ActionButton,
  Button,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  SplitPane,
  StatusBadge,
  type StatusTone,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type TreeNode,
  TreeView,
} from "@moonrake/ui";
import { useCallback, useEffect, useMemo, useState } from "react";

interface ColumnInfo {
  readonly name: string;
  readonly dataType: string;
  readonly nullable: boolean;
  readonly defaultValue: string | null;
  readonly ordinalPosition: number;
}

interface IndexInfo {
  readonly name: string;
  readonly unique: boolean;
  readonly definition: string;
}

interface TableInfo {
  readonly schema: string;
  readonly name: string;
  readonly type: string;
  readonly estimatedRows: number;
  readonly columns: readonly ColumnInfo[];
  readonly indexes: readonly IndexInfo[];
}

interface SchemaGroup {
  readonly name: string;
  readonly tables: readonly TableInfo[];
}

interface BrowseResult {
  readonly schema: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly rows: readonly Record<string, unknown>[];
  readonly totalRows: number;
  readonly limit: number;
  readonly offset: number;
  readonly durationMs: number;
}

interface BackupJobSummary {
  readonly jobName: string;
  readonly namespace: string;
  readonly status: "pending" | "running" | "succeeded" | "failed";
  readonly format: "custom" | "plain";
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly active: number;
  readonly succeeded: number;
  readonly failed: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStr(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === "string" ? val : "";
}

function readNum(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

function parseListTablesResult(raw: unknown): {
  readonly schemas: readonly SchemaGroup[];
} {
  if (!isPlainRecord(raw) || !Array.isArray(raw["schemas"])) {
    return { schemas: [] };
  }
  const schemas: SchemaGroup[] = [];
  for (const rawSchema of raw["schemas"]) {
    if (!isPlainRecord(rawSchema)) continue;
    const tables: TableInfo[] = [];
    if (Array.isArray(rawSchema["tables"])) {
      for (const rawTable of rawSchema["tables"]) {
        if (!isPlainRecord(rawTable)) continue;
        const columns: ColumnInfo[] = [];
        if (Array.isArray(rawTable["columns"])) {
          for (const rawCol of rawTable["columns"]) {
            if (!isPlainRecord(rawCol)) continue;
            const rawDef = rawCol["defaultValue"];
            columns.push({
              name: readStr(rawCol, "name"),
              dataType: readStr(rawCol, "dataType"),
              nullable: Boolean(rawCol["nullable"]),
              defaultValue: typeof rawDef === "string" ? rawDef : null,
              ordinalPosition: readNum(rawCol, "ordinalPosition"),
            });
          }
        }
        const indexes: IndexInfo[] = [];
        if (Array.isArray(rawTable["indexes"])) {
          for (const rawIdx of rawTable["indexes"]) {
            if (!isPlainRecord(rawIdx)) continue;
            indexes.push({
              name: readStr(rawIdx, "name"),
              unique: Boolean(rawIdx["unique"]),
              definition: readStr(rawIdx, "definition"),
            });
          }
        }
        tables.push({
          schema: readStr(rawTable, "schema"),
          name: readStr(rawTable, "name"),
          type: readStr(rawTable, "type") || "BASE TABLE",
          estimatedRows: readNum(rawTable, "estimatedRows"),
          columns,
          indexes,
        });
      }
    }
    schemas.push({ name: readStr(rawSchema, "name"), tables });
  }
  return { schemas };
}

function parseBrowseResult(raw: unknown): BrowseResult {
  if (!isPlainRecord(raw)) {
    return {
      schema: "",
      table: "",
      columns: [],
      rows: [],
      totalRows: 0,
      limit: 50,
      offset: 0,
      durationMs: 0,
    };
  }
  const columns: string[] = [];
  if (Array.isArray(raw["columns"])) {
    for (const col of raw["columns"]) {
      if (typeof col === "string") columns.push(col);
    }
  }
  const rows: Record<string, unknown>[] = [];
  if (Array.isArray(raw["rows"])) {
    for (const row of raw["rows"]) {
      if (isPlainRecord(row)) rows.push(row);
    }
  }
  return {
    schema: readStr(raw, "schema"),
    table: readStr(raw, "table"),
    columns,
    rows,
    totalRows: readNum(raw, "totalRows"),
    limit: readNum(raw, "limit") || 50,
    offset: readNum(raw, "offset"),
    durationMs: readNum(raw, "durationMs"),
  };
}

function parseBackupStatus(
  value: string,
): "pending" | "running" | "succeeded" | "failed" {
  if (value === "running" || value === "succeeded" || value === "failed") {
    return value;
  }
  return "pending";
}

function parseBackupItem(raw: unknown): BackupJobSummary | null {
  if (!isPlainRecord(raw)) return null;
  const jobName = readStr(raw, "jobName");
  if (!jobName) return null;
  const startedAt =
    typeof raw["startedAt"] === "string" ? raw["startedAt"] : undefined;
  const completedAt =
    typeof raw["completedAt"] === "string" ? raw["completedAt"] : undefined;
  return {
    jobName,
    namespace: readStr(raw, "namespace"),
    status: parseBackupStatus(readStr(raw, "status")),
    format: readStr(raw, "format") === "plain" ? "plain" : "custom",
    createdAt: readStr(raw, "createdAt"),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    active: readNum(raw, "active"),
    succeeded: readNum(raw, "succeeded"),
    failed: readNum(raw, "failed"),
  };
}

function parseListBackupsResult(raw: unknown): {
  readonly backups: readonly BackupJobSummary[];
} {
  if (!isPlainRecord(raw) || !Array.isArray(raw["backups"])) {
    return { backups: [] };
  }
  const backups: BackupJobSummary[] = [];
  for (const item of raw["backups"]) {
    const parsed = parseBackupItem(item);
    if (parsed) backups.push(parsed);
  }
  return { backups };
}

function backupStatusTone(status: BackupJobSummary["status"]): StatusTone {
  switch (status) {
    case "succeeded":
      return "success";
    case "running":
      return "info";
    case "failed":
      return "critical";
    case "pending":
      return "warning";
  }
}

const PAGE_SIZE = 50;

const COLUMN_DEFS: readonly DataTableColumn<ColumnInfo>[] = [
  {
    id: "name",
    header: "Column",
    sortable: true,
    accessor: (c) => c.name,
    cell: (c) => <span className="font-mono font-medium">{c.name}</span>,
  },
  {
    id: "dataType",
    header: "Type",
    sortable: true,
    accessor: (c) => c.dataType,
    cell: (c) => (
      <span className="font-mono text-muted-foreground">{c.dataType}</span>
    ),
  },
  {
    id: "nullable",
    header: "Nullable",
    accessor: (c) => c.nullable,
    cell: (c) => (
      <StatusBadge tone={c.nullable ? "neutral" : "info"} size="sm">
        {c.nullable ? "NULL" : "NOT NULL"}
      </StatusBadge>
    ),
  },
  {
    id: "defaultValue",
    header: "Default",
    accessor: (c) => c.defaultValue,
    cell: (c) => (
      <span className="font-mono text-muted-foreground">
        {c.defaultValue ?? "—"}
      </span>
    ),
  },
];

const INDEX_DEFS: readonly DataTableColumn<IndexInfo>[] = [
  {
    id: "name",
    header: "Index",
    sortable: true,
    accessor: (i) => i.name,
    cell: (i) => <span className="font-mono font-medium">{i.name}</span>,
  },
  {
    id: "unique",
    header: "Unique",
    accessor: (i) => i.unique,
    cell: (i) => (
      <StatusBadge tone={i.unique ? "success" : "neutral"} size="sm">
        {i.unique ? "Unique" : "Index"}
      </StatusBadge>
    ),
  },
  {
    id: "definition",
    header: "Definition",
    accessor: (i) => i.definition,
    cell: (i) => (
      <span className="font-mono text-xs text-muted-foreground">
        {i.definition}
      </span>
    ),
  },
];

const BACKUP_DEFS: readonly DataTableColumn<BackupJobSummary>[] = [
  {
    id: "jobName",
    header: "Job Name",
    sortable: true,
    accessor: (b) => b.jobName,
    cell: (b) => <span className="font-mono font-medium">{b.jobName}</span>,
  },
  {
    id: "status",
    header: "Status",
    sortable: true,
    accessor: (b) => b.status,
    cell: (b) => (
      <StatusBadge
        tone={backupStatusTone(b.status)}
        size="sm"
        dot
        pulse={b.status === "running"}
      >
        {b.status}
      </StatusBadge>
    ),
  },
  {
    id: "format",
    header: "Format",
    accessor: (b) => b.format,
    cell: (b) => <span className="font-mono">{b.format}</span>,
  },
  {
    id: "createdAt",
    header: "Created",
    sortable: true,
    accessor: (b) => b.createdAt,
  },
];

export default function TableBrowserPanel() {
  const { component } = useComponent();
  const canBackup = useCanAction("backup");

  const listTablesAction = useAction<
    Record<string, never>,
    { readonly schemas: readonly SchemaGroup[] }
  >("list-tables", { parse: parseListTablesResult });

  const browseTableAction = useAction<
    { schema: string; table: string; limit: number; offset: number },
    BrowseResult
  >("browse-table", { parse: parseBrowseResult });

  const listBackupsAction = useAction<
    Record<string, never>,
    { readonly backups: readonly BackupJobSummary[] }
  >("list-backups", { parse: parseListBackupsResult });

  const backupAction = useAction<
    { format: "custom" | "plain" },
    BackupJobSummary | null
  >("backup", { parse: parseBackupItem });

  const [selectedTableKey, setSelectedTableKey] = useState<string | null>(null);
  const [page, setPage] = useState(1);

  const runListTables = listTablesAction.run;
  const runListBackups = listBackupsAction.run;
  const runBrowseTable = browseTableAction.run;

  const loadMetadata = useCallback(() => {
    void runListTables({});
    void runListBackups({});
  }, [runListBackups, runListTables]);

  useEffect(() => {
    loadMetadata();
  }, [loadMetadata]);

  const schemas = listTablesAction.data?.schemas ?? [];

  const tableIndex = useMemo(() => {
    const map = new Map<string, TableInfo>();
    for (const schema of schemas) {
      for (const table of schema.tables) {
        map.set(`${schema.name}.${table.name}`, table);
      }
    }
    return map;
  }, [schemas]);

  const selectedTable = selectedTableKey
    ? (tableIndex.get(selectedTableKey) ?? null)
    : null;

  useEffect(() => {
    if (!selectedTable) return;
    void runBrowseTable({
      schema: selectedTable.schema,
      table: selectedTable.name,
      limit: PAGE_SIZE,
      offset: (page - 1) * PAGE_SIZE,
    });
  }, [page, runBrowseTable, selectedTable]);

  const treeNodes = useMemo<TreeNode<TableInfo | undefined>[]>(() => {
    return schemas.map((schema) => ({
      id: `schema:${schema.name}`,
      label: schema.name,
      badge: (
        <StatusBadge tone="neutral" size="sm">
          {schema.tables.length}
        </StatusBadge>
      ),
      children: schema.tables.map((table) => ({
        id: `${schema.name}.${table.name}`,
        label: table.name,
        description: table.type === "VIEW" ? "view" : undefined,
        badge: (
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            ~{table.estimatedRows}
          </span>
        ),
        data: table,
      })),
    }));
  }, [schemas]);

  const dataColumns = useMemo<
    DataTableColumn<Record<string, unknown>>[]
  >(() => {
    const cols = browseTableAction.data?.columns ?? [];
    return cols.map((col) => ({
      id: col,
      header: col,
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
        return (
          <span className="font-mono">
            {typeof val === "object" ? JSON.stringify(val) : String(val)}
          </span>
        );
      },
    }));
  }, [browseTableAction.data]);

  const triggerBackup = async () => {
    await backupAction.run({ format: "custom" });
    await listBackupsAction.run({});
  };

  return (
    <div className="flex h-full flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">
            Table Browser
          </h2>
          <StatusBadge tone="neutral" size="sm">
            {component.name}
          </StatusBadge>
        </div>

        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            isDisabled={listTablesAction.isLoading}
            onPress={loadMetadata}
          >
            Refresh
          </Button>
          <ActionButton
            size="sm"
            isLoading={backupAction.isLoading}
            isDisabled={!canBackup}
            loadingLabel="Starting backup..."
            confirm={{
              title: "Start pg_dump Backup Job",
              description:
                "Creates a Kubernetes Job running pg_dump against this PostgreSQL database.",
              confirmLabel: "Run Backup",
            }}
            onAction={triggerBackup}
          >
            Backup Now
          </ActionButton>
        </div>
      </div>

      {listTablesAction.error && (
        <ErrorState
          compact
          title="Failed to load database tables"
          error={listTablesAction.error}
          onRetry={loadMetadata}
        />
      )}

      <SplitPane
        direction="horizontal"
        defaultSize={28}
        minSize={18}
        maxSize={45}
        className="min-h-0 flex-1 rounded-lg border border-border"
        first={
          <div className="flex h-full flex-col overflow-auto p-2">
            <TreeView
              nodes={treeNodes}
              defaultExpandAll
              selectedId={selectedTableKey}
              emptyMessage={
                listTablesAction.isLoading
                  ? "Loading schemas..."
                  : "No tables found"
              }
              ariaLabel="Database schemas and tables"
              className="border-0 bg-transparent p-0"
              onSelect={(node) => {
                if (node.data) {
                  setSelectedTableKey(node.id);
                  setPage(1);
                }
              }}
            />
          </div>
        }
        second={
          <div className="flex h-full flex-col overflow-hidden p-3">
            <Tabs
              defaultSelectedKey="data"
              className="flex h-full flex-col gap-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-medium text-muted-foreground">
                  {selectedTable ? (
                    <span className="font-mono text-foreground">
                      {selectedTable.schema}.{selectedTable.name}
                    </span>
                  ) : (
                    "Select a table to inspect rows, columns, and indexes"
                  )}
                </div>

                <TabsList>
                  <TabsTrigger id="data">Data</TabsTrigger>
                  <TabsTrigger id="columns">Columns</TabsTrigger>
                  <TabsTrigger id="indexes">Indexes</TabsTrigger>
                  <TabsTrigger id="backups">
                    Backups ({listBackupsAction.data?.backups.length ?? 0})
                  </TabsTrigger>
                </TabsList>
              </div>

              <TabsContent id="data" className="min-h-0 flex-1">
                {!selectedTable ? (
                  <EmptyState
                    compact
                    title="No table selected"
                    description="Choose a table from the schema tree on the left to browse rows."
                  />
                ) : browseTableAction.error ? (
                  <ErrorState
                    compact
                    title="Failed to load rows"
                    error={browseTableAction.error}
                    onRetry={() => {
                      void browseTableAction.run({
                        schema: selectedTable.schema,
                        table: selectedTable.name,
                        limit: PAGE_SIZE,
                        offset: (page - 1) * PAGE_SIZE,
                      });
                    }}
                  />
                ) : (
                  <DataTable
                    data={browseTableAction.data?.rows ?? []}
                    columns={dataColumns}
                    isLoading={browseTableAction.isLoading}
                    compact
                    stickyHeader
                    pageSize={PAGE_SIZE}
                    page={page}
                    totalRows={browseTableAction.data?.totalRows ?? 0}
                    onPageChange={setPage}
                    className="h-full"
                    emptyTitle="Table is empty"
                  />
                )}
              </TabsContent>

              <TabsContent id="columns" className="min-h-0 flex-1">
                {selectedTable ? (
                  <DataTable
                    data={selectedTable.columns}
                    columns={COLUMN_DEFS}
                    compact
                    stickyHeader
                    pageSize={100}
                    className="h-full"
                    emptyTitle="No columns"
                  />
                ) : (
                  <EmptyState
                    compact
                    title="No table selected"
                    description="Select a table to inspect its columns."
                  />
                )}
              </TabsContent>

              <TabsContent id="indexes" className="min-h-0 flex-1">
                {selectedTable ? (
                  <DataTable
                    data={selectedTable.indexes}
                    columns={INDEX_DEFS}
                    compact
                    stickyHeader
                    pageSize={100}
                    className="h-full"
                    emptyTitle="No indexes"
                  />
                ) : (
                  <EmptyState
                    compact
                    title="No table selected"
                    description="Select a table to inspect its indexes."
                  />
                )}
              </TabsContent>

              <TabsContent id="backups" className="min-h-0 flex-1">
                {listBackupsAction.error ? (
                  <ErrorState
                    compact
                    title="Failed to list backup jobs"
                    error={listBackupsAction.error}
                    onRetry={() => {
                      void listBackupsAction.run({});
                    }}
                  />
                ) : (
                  <DataTable
                    data={listBackupsAction.data?.backups ?? []}
                    columns={BACKUP_DEFS}
                    isLoading={listBackupsAction.isLoading}
                    compact
                    stickyHeader
                    pageSize={25}
                    className="h-full"
                    emptyTitle="No backups yet"
                    emptyDescription="Click Backup Now to launch a Kubernetes pg_dump Job."
                  />
                )}
              </TabsContent>
            </Tabs>
          </div>
        }
      />
    </div>
  );
}
