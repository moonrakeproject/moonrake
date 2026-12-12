import { useAction, useCanAction, useComponent } from "@moonrake/plugin/react";
import {
  ActionButton,
  Button,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  Input,
  StatusBadge,
} from "@moonrake/ui";
import { useEffect, useState } from "react";

interface RevisionRow {
  readonly revision: number;
  readonly name: string;
  readonly image: string;
  readonly desiredReplicas: number;
  readonly readyReplicas: number;
  readonly createdAt: string;
  readonly active: boolean;
}

interface ListDeploymentsResult {
  readonly currentRevision: number;
  readonly revisions: readonly RevisionRow[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === "string" ? val : "";
}

function readNumber(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

function parseDeployments(raw: unknown): ListDeploymentsResult {
  if (!isRecord(raw)) {
    return { currentRevision: 0, revisions: [] };
  }
  const revisions: RevisionRow[] = [];
  if (Array.isArray(raw["revisions"])) {
    for (const item of raw["revisions"]) {
      if (!isRecord(item)) {
        continue;
      }
      revisions.push({
        revision: readNumber(item, "revision"),
        name: readString(item, "name"),
        image: readString(item, "image"),
        desiredReplicas: readNumber(item, "desiredReplicas"),
        readyReplicas: readNumber(item, "readyReplicas"),
        createdAt: readString(item, "createdAt"),
        active: item["active"] === true,
      });
    }
  }
  return {
    currentRevision: readNumber(raw, "currentRevision"),
    revisions,
  };
}

export default function DeploymentsPanel() {
  const { component } = useComponent();
  const canDeploy = useCanAction("deploy");
  const canRollback = useCanAction("rollback");

  const listAction = useAction<Record<string, never>, ListDeploymentsResult>(
    "list-deployments",
    { parse: parseDeployments },
  );
  const deployAction = useAction<{ tag?: string; image?: string }>("deploy");
  const rollbackAction = useAction<{ revision?: number }>("rollback");

  const [tagInput, setTagInput] = useState("");

  const runList = listAction.run;
  useEffect(() => {
    void runList({}).catch(() => {
      // Surfaced via listAction.error.
    });
  }, [runList]);

  const columns: readonly DataTableColumn<RevisionRow>[] = [
    {
      id: "revision",
      header: "Revision",
      accessor: (row) => row.revision,
      sortable: true,
      cell: (row) => (
        <div className="flex items-center gap-2">
          <span className="font-mono font-medium">#{row.revision}</span>
          {row.active && (
            <StatusBadge size="sm" tone="success" dot>
              Active
            </StatusBadge>
          )}
        </div>
      ),
    },
    {
      id: "image",
      header: "Image",
      accessor: (row) => row.image,
      cell: (row) => <span className="font-mono text-xs">{row.image}</span>,
    },
    {
      id: "replicas",
      header: "Replicas",
      accessor: (row) => `${row.readyReplicas}/${row.desiredReplicas}`,
      align: "right",
    },
    {
      id: "createdAt",
      header: "Created",
      accessor: (row) => row.createdAt,
      sortable: true,
      cell: (row) => (
        <span className="text-xs text-muted-foreground">
          {row.createdAt ? new Date(row.createdAt).toLocaleString() : "—"}
        </span>
      ),
    },
    {
      id: "actions",
      header: "",
      align: "right",
      cell: (row) =>
        canRollback && !row.active && row.revision > 0 ? (
          <ActionButton
            size="sm"
            variant="outline"
            isLoading={rollbackAction.isLoading}
            loadingLabel="Rolling back..."
            confirm={{
              title: `Roll back to revision #${row.revision}?`,
              description: `Deployment "${component.name}" will switch back to ${row.image || "this revision"}.`,
              confirmLabel: "Roll back",
            }}
            onAction={async () => {
              await rollbackAction.run({ revision: row.revision });
              await listAction.run({});
            }}
          >
            Rollback
          </ActionButton>
        ) : null,
    },
  ];

  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-foreground">
            Deployments
          </h2>
          <p className="text-xs text-muted-foreground">
            ReplicaSet revision history and image rollouts for {component.name}.
          </p>
        </div>

        <Button
          variant="outline"
          size="sm"
          isDisabled={listAction.isLoading}
          onPress={() => {
            void listAction.run({}).catch(() => {});
          }}
        >
          Refresh
        </Button>
      </div>

      {canDeploy && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3">
          <Input
            value={tagInput}
            onChange={(e) => setTagInput(e.target.value)}
            placeholder="Deploy new tag (e.g. v1.2.3) or full image:tag"
            aria-label="Image or tag to deploy"
            className="min-w-60 flex-1"
          />
          <ActionButton
            size="sm"
            isDisabled={tagInput.trim().length === 0}
            isLoading={deployAction.isLoading}
            loadingLabel="Deploying..."
            onAction={async () => {
              const trimmed = tagInput.trim();
              if (trimmed.includes("/") || trimmed.includes(":")) {
                await deployAction.run({ image: trimmed });
              } else {
                await deployAction.run({ tag: trimmed });
              }
              setTagInput("");
              await listAction.run({});
            }}
          >
            Deploy Tag
          </ActionButton>
        </div>
      )}

      {(listAction.error || deployAction.error || rollbackAction.error) && (
        <ErrorState
          compact
          title="Deployment operation failed"
          error={listAction.error ?? deployAction.error ?? rollbackAction.error}
          onRetry={
            listAction.error
              ? () => {
                  void listAction.run({}).catch(() => {});
                }
              : undefined
          }
        />
      )}

      <DataTable
        data={listAction.data?.revisions ?? []}
        columns={columns}
        getRowId={(row) => row.name}
        isLoading={listAction.isLoading && !listAction.data}
        searchable
        searchPlaceholder="Filter revisions or images..."
        emptyState={
          <EmptyState
            compact
            title="No deployment revisions"
            description="ReplicaSet revisions will appear here after the first rollout."
          />
        }
      />
    </div>
  );
}
