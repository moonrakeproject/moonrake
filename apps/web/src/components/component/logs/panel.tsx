import { type LogEntry, LogViewer } from "@moonrake/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { cn } from "@/lib/utils";

const POLL_INTERVAL_MS = 2_500;

export function LogsPanel({
  project,
  env,
  component,
  live = true,
  flush = false,
}: {
  project: string;
  env: string;
  component: string;
  live?: boolean;
  compact?: boolean;
  flush?: boolean;
}) {
  const can = useCan(project, env);
  const tail = useQuery({
    ...api.observability.logs(project, env, component),
    enabled: !!project && !!env && !!component && can("logs.read"),
    refetchInterval: live ? POLL_INTERVAL_MS : false,
  });

  const entries = useMemo<LogEntry[]>(
    () =>
      (tail.data ?? []).map((line, i) => ({
        id: `${line.timestamp}-${line.pod}-${i}`,
        timestamp: line.timestamp,
        message: line.message,
        level: line.level,
        source: line.pod,
      })),
    [tail.data],
  );

  if (!can("logs.read")) {
    return (
      <div
        className={cn(
          "flex h-full flex-col items-center justify-center bg-surface text-xs text-muted-foreground",
          !flush && "rounded-[8px] border border-border",
        )}
      >
        You don&apos;t have permission to read logs here.
      </div>
    );
  }

  return (
    <LogViewer
      lines={entries}
      isLoading={tail.isLoading}
      error={
        tail.isError ? tail.error.message || "Failed to load logs." : null
      }
      emptyMessage="No pod logs yet."
      flush={flush}
      onCopyError={() => toast.error("Failed to copy logs")}
    />
  );
}
