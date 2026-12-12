import {
  EmptyState,
  ErrorState,
  ScrollArea,
  Skeleton,
  StatusBadge,
} from "@moonrake/ui";
import { BellSlash, Warning } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import * as api from "@/lib/api";
import { useComponentEventsStream } from "@/lib/api/events-stream";
import { cn } from "@/lib/utils";
import { isCriticalReason, isWarningReason } from "./events";
import { timeAgo } from "./timeline";

function isWarningEvent(e: api.ComponentEvent): boolean {
  return (
    isCriticalReason(e.reason) ||
    e.type === "Warning" ||
    isWarningReason(e.reason)
  );
}

function EventListSkeleton() {
  return (
    <div className="divide-y divide-border/70">
      {[0, 1, 2, 3].map((idx) => (
        <div key={idx} className="space-y-2 py-2.5 first:pt-0">
          <div className="flex items-center gap-2">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-4 w-14 rounded-full" />
            <Skeleton className="ml-auto h-3.5 w-12" />
          </div>
          <Skeleton className="h-3.5 w-4/5" />
        </div>
      ))}
    </div>
  );
}

export function EventList({
  events,
  empty = "No events in the last hour.",
  isLoading = false,
  error = null,
  onRetry,
}: {
  events: api.ComponentEvent[];
  empty?: string;
  isLoading?: boolean;
  error?: Error | string | null;
  onRetry?: () => void;
}) {
  const [warningsOnly, setWarningsOnly] = useState(false);

  const warningCount = useMemo(
    () => events.filter(isWarningEvent).length,
    [events],
  );

  const visibleEvents = useMemo(
    () => (warningsOnly ? events.filter(isWarningEvent) : events),
    [events, warningsOnly],
  );

  if (isLoading) {
    return <EventListSkeleton />;
  }

  if (error) {
    return (
      <div className="mx-auto max-w-md py-4">
        <ErrorState
          compact
          title="Failed to load events"
          error={error}
          onRetry={onRetry}
        />
      </div>
    );
  }

  if (events.length === 0) {
    return (
      <EmptyState
        compact
        icon={<BellSlash weight="regular" />}
        title="No recent events"
        description={empty}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex shrink-0 items-center justify-between gap-2">
        <fieldset
          aria-label="Filter events"
          className="m-0 inline-flex items-center gap-1 border-0 p-0"
        >
          <button
            type="button"
            onClick={() => setWarningsOnly(false)}
            aria-pressed={!warningsOnly}
            className={cn(
              "inline-flex h-6.5 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
              !warningsOnly
                ? "border-border-strong bg-muted text-foreground"
                : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            <span>All</span>
            <span className="font-mono text-[10.5px] text-muted-foreground tabular-nums">
              {events.length}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setWarningsOnly((v) => !v)}
            aria-pressed={warningsOnly}
            className={cn(
              "inline-flex h-6.5 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
              warningsOnly
                ? "border-severity-warning/35 bg-severity-warning/12 text-severity-warning-text"
                : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            <Warning className="size-3" weight="regular" />
            <span>Warnings</span>
            {warningCount > 0 && (
              <span className="font-mono text-[10.5px] tabular-nums">
                {warningCount}
              </span>
            )}
          </button>
        </fieldset>
      </div>

      {visibleEvents.length === 0 ? (
        <EmptyState
          compact
          icon={<Warning weight="regular" />}
          title="No warning events"
          description="All recorded events in the last hour are normal."
        />
      ) : (
        <ScrollArea className="-mr-5 min-h-0 flex-1">
          <div className="divide-y divide-border/70 pr-5 [&>*:first-child]:pt-0">
            {visibleEvents.map((e) => {
              const critical = isCriticalReason(e.reason);
              const warning =
                !critical &&
                (e.type === "Warning" || isWarningReason(e.reason));
              const badgeTone = critical
                ? "critical"
                : warning
                  ? "warning"
                  : "neutral";
              const badgeLabel = e.type === "Warning" ? "Warning" : "Normal";
              return (
                <div key={e.id} className="py-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={cn(
                        "text-[13px] font-medium tracking-[-0.01em]",
                        critical && "text-severity-critical-text",
                        warning && "text-severity-warning-text",
                        !critical && !warning && "text-foreground",
                      )}
                    >
                      {e.reason}
                    </span>
                    <StatusBadge tone={badgeTone} size="sm">
                      {badgeLabel}
                    </StatusBadge>
                    {e.count > 1 && (
                      <span className="font-mono text-[10.5px] text-muted-foreground tabular-nums">
                        ×{e.count}
                      </span>
                    )}
                    <span className="font-mono text-[10.5px] text-muted-foreground/75">
                      {e.involvedKind}
                    </span>
                    <span
                      className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums"
                      title={new Date(e.timestamp).toLocaleString()}
                    >
                      {timeAgo(e.timestamp)}
                    </span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground break-words">
                    {e.message}
                  </p>
                </div>
              );
            })}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}

export function EventsTab({
  project,
  env,
  component,
}: {
  project: string;
  env: string;
  component: string;
}) {
  useComponentEventsStream(project, env, component);
  const query = useQuery({
    ...api.observability.events(project, env, component),
    enabled: !!project && !!env && !!component,
  });
  const ordered = useMemo(
    () => [...(query.data ?? [])].reverse(),
    [query.data],
  );

  return (
    <EventList
      events={ordered}
      isLoading={query.isLoading}
      error={query.isError ? query.error : null}
      onRetry={() => void query.refetch()}
    />
  );
}
