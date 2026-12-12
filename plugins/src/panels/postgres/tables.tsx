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
import { useMemo, useState } from "react";
import { api } from "../../api.ts";

type TableItem = NonNullable<
  ReturnType<typeof api.postgres.tables.list.useQuery>["data"]
>["schemas"][number]["tables"][number];
type ColumnItem = TableItem["columns"][number];
type IndexItem = TableItem["indexes"][number];
type BackupItem = NonNullable<
  ReturnType<typeof api.postgres.backups.list.useQuery>["data"]
>["backups"][number];

function backupStatusTone(status: BackupItem["status"]): StatusTone {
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

const COLUMN_DEFS: readonly DataTableColumn<ColumnItem>[] = [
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

const INDEX_DEFS: readonly DataTableColumn<IndexItem>[] = [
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

const BACKUP_DEFS: readonly DataTableColumn<BackupItem>[] = [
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
  const { component } = api.useComponent("postgres");
  const utils = api.useUtils();
  const canBackup = api.postgres.backups.create.useCan();

  const tablesQuery = api.postgres.tables.list.useQuery();
  const backupsQuery = api.postgres.backups.list.useQuery();

  const [selectedTableKey, setSelectedTableKey] = useState<string | null>(null);
  const [page, setPage] = useState(1);

  const schemas = tablesQuery.data?.schemas ?? [];

  const tableIndex = useMemo(() => {
    const map = new Map<string, TableItem>();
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

  const browseQuery = api.postgres.tables.browse.useQuery(
    {
      schema: selectedTable?.schema ?? "public",
      table: selectedTable?.name ?? "",
      limit: PAGE_SIZE,
      offset: (page - 1) * PAGE_SIZE,
    },
    { enabled: selectedTable !== null },
  );

  const createBackup = api.postgres.backups.create.useMutation({
    onSuccess: () => {
      utils.postgres.backups.list.invalidate();
    },
  });

  const treeNodes = useMemo<TreeNode<TableItem | undefined>[]>(() => {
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
    const cols = browseQuery.data?.columns ?? [];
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
  }, [browseQuery.data]);

  const refreshMetadata = () => {
    utils.postgres.tables.list.invalidate();
    utils.postgres.backups.list.invalidate();
  };

  return (
    <div className="flex h-full flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">
            Table Browser
          </h2>
          <StatusBadge tone="neutral" size="sm">
            {component}
          </StatusBadge>
        </div>

        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            isDisabled={tablesQuery.isFetching}
            onPress={refreshMetadata}
          >
            Refresh
          </Button>
          <ActionButton
            size="sm"
            isLoading={createBackup.isPending}
            isDisabled={!canBackup}
            loadingLabel="Starting backup..."
            confirm={{
              title: "Start pg_dump Backup Job",
              description:
                "Runs a managed pg_dump backup job against this PostgreSQL database.",
              confirmLabel: "Run Backup",
            }}
            onAction={async () => {
              await createBackup.mutateAsync({ format: "custom" });
            }}
          >
            Backup Now
          </ActionButton>
        </div>
      </div>

      {tablesQuery.error && (
        <ErrorState
          compact
          title="Failed to load database tables"
          error={tablesQuery.error}
          onRetry={refreshMetadata}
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
                tablesQuery.isLoading ? "Loading schemas..." : "No tables found"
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
                    Backups ({backupsQuery.data?.backups.length ?? 0})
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
                ) : browseQuery.error ? (
                  <ErrorState
                    compact
                    title="Failed to load rows"
                    error={browseQuery.error}
                    onRetry={() => {
                      void browseQuery.refetch();
                    }}
                  />
                ) : (
                  <DataTable
                    data={browseQuery.data?.rows ?? []}
                    columns={dataColumns}
                    isLoading={browseQuery.isFetching}
                    compact
                    stickyHeader
                    pageSize={PAGE_SIZE}
                    page={page}
                    totalRows={browseQuery.data?.totalRows ?? 0}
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
                {backupsQuery.error ? (
                  <ErrorState
                    compact
                    title="Failed to list backup jobs"
                    error={backupsQuery.error}
                    onRetry={() => {
                      void backupsQuery.refetch();
                    }}
                  />
                ) : (
                  <DataTable
                    data={backupsQuery.data?.backups ?? []}
                    columns={BACKUP_DEFS}
                    isLoading={backupsQuery.isFetching}
                    compact
                    stickyHeader
                    pageSize={25}
                    className="h-full"
                    emptyTitle="No backups yet"
                    emptyDescription="Click Backup Now to launch a pg_dump backup job."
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
