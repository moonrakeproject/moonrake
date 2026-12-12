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
import { useState } from "react";
import { api } from "../api.ts";

type RevisionRow = NonNullable<
  ReturnType<typeof api.deployments.list.useQuery>["data"]
>["revisions"][number];

export default function DeploymentsPanel() {
  const { component } = api.useComponent();
  const canDeploy = api.deployments.deploy.useCan();
  const canRollback = api.deployments.rollback.useCan();
  const utils = api.useUtils();

  const listQuery = api.deployments.list.useQuery();
  const deployMutation = api.deployments.deploy.useMutation({
    onSuccess: () => {
      utils.deployments.list.invalidate();
      utils.runtime.status.invalidate();
    },
  });
  const rollbackMutation = api.deployments.rollback.useMutation({
    onSuccess: () => {
      utils.deployments.list.invalidate();
      utils.runtime.status.invalidate();
    },
  });

  const [tagInput, setTagInput] = useState("");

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
            isLoading={rollbackMutation.isPending}
            loadingLabel="Rolling back..."
            confirm={{
              title: `Roll back to revision #${row.revision}?`,
              description: `Deployment "${component}" will switch back to ${row.image || "this revision"}.`,
              confirmLabel: "Roll back",
            }}
            onAction={async () => {
              await rollbackMutation.mutateAsync({ revision: row.revision });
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
            ReplicaSet revision history and image rollouts for {component}.
          </p>
        </div>

        <Button
          variant="outline"
          size="sm"
          isDisabled={listQuery.isFetching}
          onPress={() => {
            void listQuery.refetch();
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
            isLoading={deployMutation.isPending}
            loadingLabel="Deploying..."
            onAction={async () => {
              const trimmed = tagInput.trim();
              if (trimmed.includes("/") || trimmed.includes(":")) {
                await deployMutation.mutateAsync({ image: trimmed });
              } else {
                await deployMutation.mutateAsync({ tag: trimmed });
              }
              setTagInput("");
            }}
          >
            Deploy Tag
          </ActionButton>
        </div>
      )}

      {(listQuery.error || deployMutation.error || rollbackMutation.error) && (
        <ErrorState
          compact
          title="Deployment operation failed"
          error={
            listQuery.error ?? deployMutation.error ?? rollbackMutation.error
          }
          onRetry={
            listQuery.error
              ? () => {
                  void listQuery.refetch();
                }
              : undefined
          }
        />
      )}

      <DataTable
        data={listQuery.data?.revisions ?? []}
        columns={columns}
        getRowId={(row) => row.name}
        isLoading={listQuery.isLoading && !listQuery.data}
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
