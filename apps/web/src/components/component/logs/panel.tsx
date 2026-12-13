import {
  ErrorState,
  type LogEntry,
  LogViewer,
  StatusBadge,
} from "@moonrake/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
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
  compact = false,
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
        id: `${line.timestamp}-${line.replica}-${i}`,
        timestamp: line.timestamp,
        message: line.message,
        level: line.level,
        source: line.replica,
      })),
    [tail.data],
  );

  const sourceCount = useMemo(() => {
    const replicas = new Set<string>();
    for (const entry of entries) {
      if (entry.source) replicas.add(entry.source);
    }
    return replicas.size;
  }, [entries]);

  const [sourceOverride, setSourceOverride] = useState<boolean | null>(null);
  const showSource = !compact && (sourceOverride ?? sourceCount > 1);

  if (!can("logs.read")) {
    return (
      <div
        className={cn(
          "flex h-full items-center justify-center bg-surface p-6",
          !flush && "rounded-[10px] border border-border",
        )}
      >
        <div className="w-full max-w-md">
          <ErrorState
            tone="neutral"
            compact
            title="Logs unavailable"
            message="You don't have permission to read logs in this environment."
          />
        </div>
      </div>
    );
  }

  const statusBadge =
    !compact && live && !tail.isLoading && !tail.isError ? (
      <StatusBadge tone="success" size="sm" dot pulse>
        Live
      </StatusBadge>
    ) : undefined;

  const toolbar =
    !compact && sourceCount > 0 ? (
      <button
        type="button"
        onClick={() => setSourceOverride(!showSource)}
        aria-pressed={showSource}
        title={showSource ? "Hide replica prefix" : "Show replica prefix"}
        className={cn(
          "inline-flex h-7 shrink-0 cursor-pointer items-center rounded-md border px-2 font-mono text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
          showSource
            ? "border-border-strong bg-muted text-foreground"
            : "border-border bg-card text-muted-foreground hover:border-border-strong hover:text-foreground",
        )}
      >
        Replicas
      </button>
    ) : undefined;

  return (
    <LogViewer
      lines={entries}
      isLoading={tail.isLoading}
      error={
        tail.isError ? tail.error.message || "Failed to load logs." : null
      }
      emptyMessage="No logs yet."
      flush={flush}
      filterable={!compact}
      showSource={showSource}
      statusBadge={statusBadge}
      toolbar={toolbar}
      onCopyError={() => toast.error("Failed to copy logs")}
    />
  );
}
