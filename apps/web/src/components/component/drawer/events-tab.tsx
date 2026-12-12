import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { ScrollArea } from "@moonrake/ui";
import * as api from "@/lib/api";
import { useComponentEventsStream } from "@/lib/api/events-stream";
import { cn } from "@/lib/utils";
import { isCriticalReason, isWarningReason } from "./events";
import { timeAgo } from "./timeline";

export function EventList({
  events,
  empty = "No events in the last hour.",
}: {
  events: api.ComponentEvent[];
  empty?: string;
}) {
  if (events.length === 0) {
    return <p className="text-xs text-muted-foreground py-4">{empty}</p>;
  }
  return (
    <ScrollArea className="h-full -mr-6">
      <div className="divide-y [&>*:first-child]:pt-0 pr-6">
        {events.map((e) => {
          const critical = isCriticalReason(e.reason);
          const warning =
            !critical && (e.type === "Warning" || isWarningReason(e.reason));
          return (
            <div key={e.id} className="py-1.5">
              <div className="flex items-center gap-1.5">
                <span
                  className={cn(
                    "text-sm font-medium",
                    critical && "text-severity-critical-text",
                    warning && "text-severity-warning-text",
                  )}
                >
                  {e.reason}
                </span>
                {e.count > 1 && (
                  <span className="text-[10px] text-muted-foreground tabular-nums">
                    ×{e.count}
                  </span>
                )}
                <span className="text-[10px] font-mono text-muted-foreground/70">
                  {e.involvedKind}
                </span>
                <span
                  className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums"
                  title={new Date(e.timestamp).toLocaleString()}
                >
                  {timeAgo(e.timestamp)}
                </span>
              </div>
              <p className="text-xs text-muted-foreground mt-0.5 leading-snug break-words">
                {e.message}
              </p>
            </div>
          );
        })}
      </div>
    </ScrollArea>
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
  const { data: events = [] } = useQuery({
    ...api.observability.events(project, env, component),
    enabled: !!project && !!env && !!component,
  });
  const ordered = useMemo(() => [...events].reverse(), [events]);

  return <EventList events={ordered} />;
}
