import { useAction, useCanAction, useComponent } from "@moonrake/plugin/react";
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

interface PodRow {
  readonly name: string;
  readonly phase: string;
  readonly ready: boolean;
  readonly restarts: number;
  readonly image: string;
  readonly startedAt?: string;
}

interface AppStatusResult {
  readonly phase: string;
  readonly image: string;
  readonly revision: number;
  readonly desiredReplicas: number;
  readonly readyReplicas: number;
  readonly availableReplicas: number;
  readonly updatedReplicas: number;
  readonly pods: readonly PodRow[];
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

function parseAppStatus(raw: unknown): AppStatusResult {
  if (!isRecord(raw)) {
    return {
      phase: "unknown",
      image: "",
      revision: 0,
      desiredReplicas: 0,
      readyReplicas: 0,
      availableReplicas: 0,
      updatedReplicas: 0,
      pods: [],
    };
  }
  const pods: PodRow[] = [];
  if (Array.isArray(raw["pods"])) {
    for (const item of raw["pods"]) {
      if (!isRecord(item)) {
        continue;
      }
      const startedAt = readString(item, "startedAt");
      pods.push({
        name: readString(item, "name"),
        phase: readString(item, "phase"),
        ready: item["ready"] === true,
        restarts: readNumber(item, "restarts"),
        image: readString(item, "image"),
        ...(startedAt.length > 0 ? { startedAt } : {}),
      });
    }
  }
  return {
    phase: readString(raw, "phase") || "unknown",
    image: readString(raw, "image"),
    revision: readNumber(raw, "revision"),
    desiredReplicas: readNumber(raw, "desiredReplicas"),
    readyReplicas: readNumber(raw, "readyReplicas"),
    availableReplicas: readNumber(raw, "availableReplicas"),
    updatedReplicas: readNumber(raw, "updatedReplicas"),
    pods,
  };
}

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
    header: "Pod",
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
  const { component, outputs } = useComponent();
  const canDeploy = useCanAction("deploy");
  const canScale = useCanAction("scale");

  const statusAction = useAction<Record<string, never>, AppStatusResult>(
    "get-status",
    { parse: parseAppStatus },
  );
  const deployAction = useAction<{ restart?: boolean }>("deploy");
  const scaleAction = useAction<{ replicas: number }>("scale");

  const [replicaInput, setReplicaInput] = useState("1");

  const runStatus = statusAction.run;
  useEffect(() => {
    void runStatus({}).catch(() => {
      // Error state is surfaced via statusAction.error.
    });
  }, [runStatus]);

  useEffect(() => {
    if (statusAction.data !== undefined) {
      setReplicaInput(String(statusAction.data.desiredReplicas));
    }
  }, [statusAction.data]);

  const urlOutput = outputs.find((o) => o.name === "URL")?.value;
  const internalUrlOutput = outputs.find(
    (o) => o.name === "INTERNAL_URL",
  )?.value;

  const status = statusAction.data;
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
              {component.name}
            </h2>
            <StatusBadge
              tone={status ? phaseTone(status.phase) : "neutral"}
              dot
              pulse={status?.phase === "deploying"}
            >
              {status ? status.phase : (component.status ?? "Loading")}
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
            isDisabled={statusAction.isLoading}
            onPress={() => {
              void statusAction.run({}).catch(() => {});
            }}
          >
            Refresh
          </Button>
          {canDeploy && (
            <ActionButton
              size="sm"
              isLoading={deployAction.isLoading}
              loadingLabel="Restarting..."
              confirm={{
                title: `Restart ${component.name}?`,
                description:
                  "This triggers a rolling restart across all app pods.",
                confirmLabel: "Restart",
              }}
              onAction={async () => {
                await deployAction.run({ restart: true });
                await statusAction.run({});
              }}
            >
              Rolling Restart
            </ActionButton>
          )}
        </div>
      </div>

      {statusAction.error && (
        <ErrorState
          compact
          title="Unable to load app status"
          error={statusAction.error}
          onRetry={() => {
            void statusAction.run({}).catch(() => {});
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
              Adjust desired Deployment replicas (0–100).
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
              isLoading={scaleAction.isLoading}
              loadingLabel="Scaling..."
              onAction={async () => {
                await scaleAction.run({ replicas: parsedReplicas });
                await statusAction.run({});
              }}
            >
              Apply Replicas
            </ActionButton>
          </div>
        </div>
      )}

      {(deployAction.error || scaleAction.error) && (
        <ErrorState
          compact
          title="Action failed"
          error={deployAction.error ?? scaleAction.error}
        />
      )}

      <DataTable
        data={status?.pods ?? []}
        columns={podColumns}
        getRowId={(row) => row.name}
        isLoading={statusAction.isLoading && !status}
        compact
        searchable
        searchPlaceholder="Filter pods..."
        emptyState={
          <EmptyState
            compact
            title="No running pods"
            description="No pods matched this Deployment yet."
          />
        }
      />
    </div>
  );
}
