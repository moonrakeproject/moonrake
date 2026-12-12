import {
  ArrowCounterClockwise,
  ArrowsClockwise,
  ArrowsDownUp,
  CaretRight,
  Check,
  CloudSlash,
  DownloadSimple,
  HardDrive,
  HardDrives,
  Heartbeat,
  Network,
  PencilSimple,
  Record as RecordIcon,
  SpinnerGap,
  WifiSlash,
  X,
} from "@phosphor-icons/react";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { type KubeEventCategory, reasonCategory } from "./events";

// --- Types ---

export interface KubeEvent {
  id: string;
  type: "Normal" | "Warning";
  reason: string;
  message: string;
  timestamp: string;
}

export interface Deployment {
  id: string;
  image: string;
  previousImage?: string;
  status:
    | "rolling_out"
    | "succeeded"
    | "failed"
    | "rolling_back"
    | "rolled_back";
  startedAt: string;
  completedAt?: string;
  actor?: string;
  commit?: { sha: string; url?: string };
  events: KubeEvent[];
}

export type ActionType =
  | "scaled"
  | "config_updated"
  | "variable_added"
  | "variable_removed"
  | "route_added"
  | "route_removed"
  | "volume_attached"
  | "volume_detached"
  | "restarted";

export interface Action {
  id: string;
  type: ActionType;
  message: string;
  timestamp: string;
  actor?: string;
  events: KubeEvent[];
}

export type TimelineEntry =
  | { kind: "deployment"; deployment: Deployment }
  | { kind: "action"; action: Action }
  | { kind: "event"; event: KubeEvent };

export interface EventTimelineProps {
  entries: TimelineEntry[];
}

// --- Helpers ---

export function timeAgo(timestamp: string): string {
  const seconds = Math.floor(
    (Date.now() - new Date(timestamp).getTime()) / 1000,
  );
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function formatDuration(start: string, end?: string): string | null {
  if (!end) return null;
  const ms = new Date(end).getTime() - new Date(start).getTime();
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  return remaining > 0 ? `${minutes}m ${remaining}s` : `${minutes}m`;
}

function imageTag(image: string): string {
  const tag = image.split(":")[1];
  return tag ?? "latest";
}

// --- Status styles ---

const deploymentStatusIcon: Record<Deployment["status"], React.ReactNode> = {
  rolling_out: (
    <SpinnerGap
      className="size-3.5 text-severity-info animate-spin"
      weight="regular"
    />
  ),
  succeeded: (
    <Check className="size-3.5 text-severity-success-text" weight="bold" />
  ),
  failed: <X className="size-3.5 text-severity-critical-text" weight="bold" />,
  rolling_back: (
    <SpinnerGap
      className="size-3.5 text-severity-warning-text animate-spin"
      weight="regular"
    />
  ),
  rolled_back: (
    <ArrowCounterClockwise
      className="size-3.5 text-muted-foreground"
      weight="regular"
    />
  ),
};

const deploymentStatusText: Record<Deployment["status"], string> = {
  rolling_out: "text-severity-info-text",
  succeeded: "text-severity-success-text",
  failed: "text-severity-critical-text",
  rolling_back: "text-severity-warning-text",
  rolled_back: "text-muted-foreground",
};

const deploymentStatusLabel: Record<Deployment["status"], string> = {
  rolling_out: "Rolling out",
  succeeded: "Deployed",
  failed: "Failed",
  rolling_back: "Rolling back",
  rolled_back: "Rolled back",
};

// --- Action icons ---

const actionIcon: Record<ActionType, React.ReactNode> = {
  scaled: (
    <ArrowsDownUp className="size-3.5 text-muted-foreground" weight="regular" />
  ),
  config_updated: (
    <PencilSimple className="size-3.5 text-muted-foreground" weight="regular" />
  ),
  variable_added: (
    <PencilSimple className="size-3.5 text-muted-foreground" weight="regular" />
  ),
  variable_removed: (
    <PencilSimple className="size-3.5 text-muted-foreground" weight="regular" />
  ),
  route_added: (
    <Network className="size-3.5 text-muted-foreground" weight="regular" />
  ),
  route_removed: (
    <Network className="size-3.5 text-muted-foreground" weight="regular" />
  ),
  volume_attached: (
    <HardDrive className="size-3.5 text-muted-foreground" weight="regular" />
  ),
  volume_detached: (
    <HardDrive className="size-3.5 text-muted-foreground" weight="regular" />
  ),
  restarted: (
    <ArrowsClockwise
      className="size-3.5 text-muted-foreground"
      weight="regular"
    />
  ),
};

// --- Event icons ---

const categoryIcon: Record<
  KubeEventCategory,
  (warning: boolean) => React.ReactNode
> = {
  container: (w) =>
    w ? (
      <ArrowsClockwise
        className="size-3 text-severity-warning-text"
        weight="regular"
      />
    ) : (
      <Check className="size-3 text-muted-foreground" weight="regular" />
    ),
  image: (w) =>
    w ? (
      <DownloadSimple
        className="size-3 text-severity-warning-text"
        weight="regular"
      />
    ) : (
      <DownloadSimple
        className="size-3 text-muted-foreground"
        weight="regular"
      />
    ),
  probe: () => (
    <Heartbeat className="size-3 text-severity-warning-text" weight="regular" />
  ),
  scheduling: (w) =>
    w ? (
      <CloudSlash
        className="size-3 text-severity-warning-text"
        weight="regular"
      />
    ) : (
      <HardDrives className="size-3 text-muted-foreground" weight="regular" />
    ),
  scaling: () => (
    <ArrowsDownUp className="size-3 text-muted-foreground" weight="regular" />
  ),
  volume: (w) =>
    w ? (
      <HardDrive
        className="size-3 text-severity-warning-text"
        weight="regular"
      />
    ) : (
      <HardDrive className="size-3 text-muted-foreground" weight="regular" />
    ),
  node: (w) =>
    w ? (
      <CloudSlash
        className="size-3 text-severity-critical-text"
        weight="regular"
      />
    ) : (
      <HardDrives className="size-3 text-muted-foreground" weight="regular" />
    ),
  network: (w) =>
    w ? (
      <WifiSlash
        className="size-3 text-severity-warning-text"
        weight="regular"
      />
    ) : (
      <Network className="size-3 text-muted-foreground" weight="regular" />
    ),
  lifecycle: () => (
    <RecordIcon className="size-3 text-muted-foreground" weight="regular" />
  ),
  unknown: () => (
    <RecordIcon className="size-3 text-muted-foreground" weight="regular" />
  ),
};

function eventIcon(
  reason: string,
  type: "Normal" | "Warning",
): React.ReactNode {
  const cat = reasonCategory(reason);
  return categoryIcon[cat](type === "Warning");
}

// --- Components ---

function DeploymentEntry({ deployment }: { deployment: Deployment }) {
  const [open, setOpen] = useState(
    deployment.status === "failed" ||
      deployment.status === "rolling_out" ||
      deployment.status === "rolling_back",
  );
  const duration = formatDuration(deployment.startedAt, deployment.completedAt);
  const hasEvents = deployment.events.length > 0;

  return (
    <div>
      <button
        type="button"
        disabled={!hasEvents}
        aria-expanded={hasEvents ? open : undefined}
        onClick={() => hasEvents && setOpen(!open)}
        className={cn(
          "-mx-1.5 flex w-[calc(100%+0.75rem)] items-start gap-2 rounded-md px-1.5 py-2 text-left transition-colors outline-none",
          hasEvents &&
            "cursor-pointer hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50",
        )}
      >
        <span className="mt-0.5 shrink-0">
          {deploymentStatusIcon[deployment.status]}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                className={cn(
                  "text-xs font-medium",
                  deploymentStatusText[deployment.status],
                )}
              >
                {deploymentStatusLabel[deployment.status]}
              </span>
              <span className="text-xs font-mono text-foreground truncate">
                {imageTag(deployment.image)}
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {duration && (
                <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                  {duration}
                </span>
              )}
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                {timeAgo(deployment.startedAt)}
              </span>
              {hasEvents && (
                <CaretRight
                  className={cn(
                    "size-3 text-muted-foreground transition-transform",
                    open && "rotate-90",
                  )}
                  weight="regular"
                />
              )}
            </div>
          </div>
          <div className="flex items-center gap-1.5 mt-0.5">
            {deployment.commit && (
              <span className="text-[10px] text-muted-foreground font-mono">
                {deployment.commit.url ? (
                  <a
                    href={deployment.commit.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hover:underline underline-offset-2 hover:text-foreground transition-colors"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {deployment.commit.sha.slice(0, 7)}
                  </a>
                ) : (
                  deployment.commit.sha.slice(0, 7)
                )}
              </span>
            )}
            {deployment.actor && (
              <span className="text-[10px] text-muted-foreground">
                {deployment.actor}
              </span>
            )}
            {deployment.previousImage && (
              <span className="text-[10px] text-muted-foreground">
                from {imageTag(deployment.previousImage)}
              </span>
            )}
          </div>
        </div>
      </button>

      {open && hasEvents && (
        <div className="ml-4 pl-3 border-l border-border space-y-0 mb-1">
          {deployment.events.map((ev) => (
            <KubeEventRow key={ev.id} event={ev} />
          ))}
        </div>
      )}
    </div>
  );
}

function ActionEntry({ action }: { action: Action }) {
  const [open, setOpen] = useState(false);
  const hasEvents = action.events.length > 0;

  return (
    <div>
      <button
        type="button"
        disabled={!hasEvents}
        aria-expanded={hasEvents ? open : undefined}
        onClick={() => hasEvents && setOpen(!open)}
        className={cn(
          "-mx-1.5 flex w-[calc(100%+0.75rem)] items-start gap-2 rounded-md px-1.5 py-2 text-left transition-colors outline-none",
          hasEvents &&
            "cursor-pointer hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50",
        )}
      >
        <span className="mt-0.5 shrink-0">{actionIcon[action.type]}</span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">
              {action.message}
            </p>
            <div className="flex items-center gap-2 shrink-0">
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                {timeAgo(action.timestamp)}
              </span>
              {hasEvents && (
                <CaretRight
                  className={cn(
                    "size-3 text-muted-foreground transition-transform",
                    open && "rotate-90",
                  )}
                  weight="regular"
                />
              )}
            </div>
          </div>
          {action.actor && (
            <p className="text-[10px] text-muted-foreground mt-0.5">
              {action.actor}
            </p>
          )}
        </div>
      </button>

      {open && hasEvents && (
        <div className="ml-4 pl-3 border-l border-border space-y-0 mb-1">
          {action.events.map((ev) => (
            <KubeEventRow key={ev.id} event={ev} />
          ))}
        </div>
      )}
    </div>
  );
}

function KubeEventRow({ event }: { event: KubeEvent }) {
  return (
    <div className="py-1 flex items-start gap-2">
      <span className="mt-0.5 shrink-0">
        {eventIcon(event.reason, event.type)}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <p
            className={cn(
              "text-[11px] font-medium",
              event.type === "Warning"
                ? "text-severity-warning-text"
                : "text-muted-foreground",
            )}
          >
            {event.reason}
          </p>
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
            {timeAgo(event.timestamp)}
          </span>
        </div>
        <p className="text-[10px] text-muted-foreground leading-snug">
          {event.message}
        </p>
      </div>
    </div>
  );
}

export function EventTimeline({ entries }: EventTimelineProps) {
  if (entries.length === 0) return null;

  return (
    <div className="space-y-0.5">
      {entries.map((entry) => {
        if (entry.kind === "deployment") {
          return (
            <DeploymentEntry
              key={entry.deployment.id}
              deployment={entry.deployment}
            />
          );
        }
        if (entry.kind === "action") {
          return <ActionEntry key={entry.action.id} action={entry.action} />;
        }
        return <KubeEventRow key={entry.event.id} event={entry.event} />;
      })}
    </div>
  );
}
