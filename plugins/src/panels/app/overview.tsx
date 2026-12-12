import {
  ActionButton,
  Button,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  Input,
  MetricCard,
  StatusBadge,
  type StatusTone,
} from "@moonrake/ui";
import { useEffect, useState } from "react";
import { api } from "../../api.ts";

type PodRow = NonNullable<
  ReturnType<typeof api.app.runtime.status.useQuery>["data"]
>["pods"][number];

function phaseTone(phase: string): StatusTone {
  switch (phase.toLowerCase()) {
    case "running":
      return "success";
    case "deploying":
    case "pending":
      return "info";
    case "scaled-to-zero":
      return "warning";
    case "failed":
    case "crashloopbackoff":
      return "critical";
    default:
      return "neutral";
  }
}

const podColumns: readonly DataTableColumn<PodRow>[] = [
  {
    id: "name",
    header: "Replica",
    accessor: (row) => row.name,
    sortable: true,
    cell: (row) => <span className="font-mono text-xs">{row.name}</span>,
  },
  {
    id: "phase",
    header: "Status",
    accessor: (row) => row.phase,
    sortable: true,
    cell: (row) => (
      <StatusBadge
        size="sm"
        dot
        tone={row.ready ? "success" : phaseTone(row.phase)}
      >
        {row.ready ? "Ready" : row.phase}
      </StatusBadge>
    ),
  },
  {
    id: "restarts",
    header: "Restarts",
    accessor: (row) => row.restarts,
    sortable: true,
    align: "right",
  },
  {
    id: "image",
    header: "Image",
    accessor: (row) => row.image,
    cell: (row) => (
      <span className="font-mono text-xs text-muted-foreground">
        {row.image || "—"}
      </span>
    ),
  },
];

export default function OverviewPanel() {
  const { component, outputs } = api.useComponent("app");
  const canDeploy = api.app.deployments.deploy.useCan();
  const canScale = api.app.runtime.scale.useCan();
  const utils = api.useUtils();

  const statusQuery = api.app.runtime.status.useQuery();
  const deployMutation = api.app.deployments.deploy.useMutation({
    onSuccess: () => {
      utils.app.runtime.status.invalidate();
      utils.app.deployments.list.invalidate();
    },
  });
  const scaleMutation = api.app.runtime.scale.useMutation({
    onSuccess: () => {
      utils.app.runtime.status.invalidate();
    },
  });

  const [replicaInput, setReplicaInput] = useState("1");

  useEffect(() => {
    if (statusQuery.data !== undefined) {
      setReplicaInput(String(statusQuery.data.desiredReplicas));
    }
  }, [statusQuery.data]);

  const urlOutput = outputs.URL || undefined;
  const internalUrlOutput = outputs.INTERNAL_URL || undefined;

  const status = statusQuery.data;
  const parsedReplicas = Number.parseInt(replicaInput, 10);
  const validReplicas =
    Number.isInteger(parsedReplicas) &&
    parsedReplicas >= 0 &&
    parsedReplicas <= 100;

  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">
              {component}
            </h2>
            <StatusBadge
              tone={status ? phaseTone(status.phase) : "neutral"}
              dot
              pulse={status?.phase === "deploying"}
            >
              {status ? status.phase : "Loading"}
            </StatusBadge>
          </div>
          {status?.image && (
            <p className="font-mono text-xs text-muted-foreground">
              {status.image}
            </p>
          )}
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            isDisabled={statusQuery.isFetching}
            onPress={() => {
              void statusQuery.refetch();
            }}
          >
            Refresh
          </Button>
          {canDeploy && (
            <ActionButton
              size="sm"
              isLoading={deployMutation.isPending}
              loadingLabel="Restarting..."
              confirm={{
                title: `Restart ${component}?`,
                description:
                  "This triggers a rolling restart across all app replicas.",
                confirmLabel: "Restart",
              }}
              onAction={async () => {
                await deployMutation.mutateAsync({ restart: true });
              }}
            >
              Rolling Restart
            </ActionButton>
          )}
        </div>
      </div>

      {statusQuery.error && (
        <ErrorState
          compact
          title="Unable to load app status"
          error={statusQuery.error}
          onRetry={() => {
            void statusQuery.refetch();
          }}
        />
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <MetricCard
          label="Ready Replicas"
          value={
            status ? `${status.readyReplicas} / ${status.desiredReplicas}` : "—"
          }
          description={
            status ? `${status.availableReplicas} available` : undefined
          }
        />
        <MetricCard
          label="Rollout Revision"
          value={status ? `#${status.revision}` : "—"}
          description={status ? `${status.updatedReplicas} updated` : undefined}
        />
        <MetricCard
          label="Endpoint"
          value={urlOutput ?? internalUrlOutput ?? "—"}
          description={
            internalUrlOutput && urlOutput ? internalUrlOutput : undefined
          }
        />
      </div>

      {canScale && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-3">
          <div>
            <div className="text-xs font-medium text-foreground">Scaling</div>
            <p className="text-xs text-muted-foreground">
              Adjust desired app replicas (0–100).
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Input
              type="number"
              min={0}
              max={100}
              value={replicaInput}
              onChange={(e) => setReplicaInput(e.target.value)}
              aria-label="Replica count"
              className="w-24"
            />
            <ActionButton
              size="sm"
              variant="outline"
              isDisabled={!validReplicas}
              isLoading={scaleMutation.isPending}
              loadingLabel="Scaling..."
              onAction={async () => {
                await scaleMutation.mutateAsync({ replicas: parsedReplicas });
              }}
            >
              Apply Replicas
            </ActionButton>
          </div>
        </div>
      )}

      {(deployMutation.error || scaleMutation.error) && (
        <ErrorState
          compact
          title="Action failed"
          error={deployMutation.error ?? scaleMutation.error}
        />
      )}

      <DataTable
        data={status?.pods ?? []}
        columns={podColumns}
        getRowId={(row) => row.name}
        isLoading={statusQuery.isLoading && !status}
        compact
        searchable
        searchPlaceholder="Filter replicas..."
        emptyState={
          <EmptyState
            compact
            title="No running replicas"
            description="No replicas are running for this app yet."
          />
        }
      />
    </div>
  );
}
