import {
  ArrowDownIcon,
  CheckIcon,
  CopyIcon,
  SearchIcon,
  WrapTextIcon,
  XIcon,
} from "lucide-react";
import type * as React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../lib/utils";
import { ScrollArea } from "./scroll-area";
import { Spinner } from "./spinner";

const AT_BOTTOM_THRESHOLD_PX = 24;

const HTTP_LINE_RE =
  /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)\s+(\d{3})(.*)$/;

export interface LogEntry {
  id?: string;
  timestamp?: string;
  message: string;
  level?: string;
  source?: string;
}

export interface LogViewerProps {
  lines: readonly LogEntry[];
  isLoading?: boolean;
  error?: string | null;
  emptyMessage?: string;
  loadingMessage?: string;
  flush?: boolean;
  filterable?: boolean;
  filterQuery?: string;
  onFilterChange?: (query: string) => void;
  filterPlaceholder?: string;
  showTimestamps?: boolean;
  showSource?: boolean;
  copyable?: boolean;
  onCopyError?: (error: unknown) => void;
  wrap?: boolean;
  statusBadge?: React.ReactNode;
  toolbar?: React.ReactNode;
  className?: string;
}

export interface FormatLogTimeArgs {
  timestamp?: string;
}

function formatLogTime({ timestamp }: FormatLogTimeArgs): string {
  if (!timestamp) return "";
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export interface FilterLogsArgs {
  lines: readonly LogEntry[];
  query: string;
}

function filterLogs({ lines, query }: FilterLogsArgs): readonly LogEntry[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return lines;
  return lines.filter((line) => {
    if (line.message.toLowerCase().includes(trimmed)) return true;
    if (line.level && line.level.toLowerCase().includes(trimmed)) return true;
    if (line.source && line.source.toLowerCase().includes(trimmed)) return true;
    return false;
  });
}

export interface SerializeLogsArgs {
  lines: readonly LogEntry[];
  includeTimestamps?: boolean;
}

function serializeLogs({
  lines,
  includeTimestamps = true,
}: SerializeLogsArgs): string {
  return lines
    .map((line) => {
      const ts = includeTimestamps
        ? formatLogTime({ timestamp: line.timestamp })
        : "";
      const prefix = [ts, line.source].filter(Boolean).join(" ");
      return prefix ? `${prefix} ${line.message}` : line.message;
    })
    .join("\n");
}

function resolveLevelClass(level: string | undefined): string | undefined {
  if (!level) return undefined;
  const normalized = level.toLowerCase();
  if (
    normalized === "error" ||
    normalized === "fatal" ||
    normalized === "critical" ||
    normalized === "err"
  ) {
    return "text-severity-critical-text";
  }
  if (normalized === "warn" || normalized === "warning") {
    return "text-severity-warning-text";
  }
  if (normalized === "debug" || normalized === "trace") {
    return "text-muted-foreground";
  }
  return undefined;
}

function statusTone(code: number): string {
  if (code >= 500) return "text-severity-critical-text font-medium";
  if (code >= 400) return "text-severity-warning-text font-medium";
  return "text-muted-foreground";
}

function LogMessage({ message, level }: { message: string; level?: string }) {
  const toneClass = resolveLevelClass(level);
  if (toneClass) {
    return <span className={cn("flex-1", toneClass)}>{message}</span>;
  }

  const httpMatch = HTTP_LINE_RE.exec(message);
  if (httpMatch && httpMatch[1] && httpMatch[2] && httpMatch[3]) {
    const method = httpMatch[1];
    const route = httpMatch[2];
    const statusStr = httpMatch[3];
    const rest = httpMatch[4] ?? "";
    const code = Number.parseInt(statusStr, 10);
    return (
      <span className="flex-1">
        <span className="text-muted-foreground">{method}</span>{" "}
        <span className="text-foreground/90">{route}</span>{" "}
        <span className={cn("tabular-nums", statusTone(code))}>
          {statusStr}
        </span>
        {rest && <span className="text-muted-foreground/70">{rest}</span>}
      </span>
    );
  }

  return <span className="flex-1 text-foreground/85">{message}</span>;
}

function LogViewer({
  lines,
  isLoading = false,
  error = null,
  emptyMessage = "No logs yet.",
  loadingMessage = "Loading logs...",
  flush = false,
  filterable = false,
  filterQuery: controlledFilter,
  onFilterChange,
  filterPlaceholder = "Filter logs...",
  showTimestamps = true,
  showSource = false,
  copyable = true,
  onCopyError,
  wrap: initialWrap = true,
  statusBadge,
  toolbar,
  className,
}: LogViewerProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isFollowing, setIsFollowing] = useState(true);
  const [copied, setCopied] = useState(false);
  const [wrapLines, setWrapLines] = useState(initialWrap);
  const [uncontrolledFilter, setUncontrolledFilter] = useState("");

  const activeQuery = controlledFilter ?? uncontrolledFilter;
  const setQuery = useCallback(
    (next: string) => {
      if (controlledFilter === undefined) {
        setUncontrolledFilter(next);
      }
      onFilterChange?.(next);
    },
    [controlledFilter, onFilterChange],
  );

  const visibleLines = useMemo(
    () => filterLogs({ lines, query: activeQuery }),
    [lines, activeQuery],
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isFollowing) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [visibleLines.length, isFollowing]);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsFollowing(distanceFromBottom <= AT_BOTTOM_THRESHOLD_PX);
  }, []);

  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setIsFollowing(true);
  }, []);

  const handleCopy = useCallback(async () => {
    if (visibleLines.length === 0) return;
    const text = serializeLogs({
      lines: visibleLines,
      includeTimestamps: showTimestamps,
    });
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      onCopyError?.(err);
    }
  }, [onCopyError, showTimestamps, visibleLines]);

  const showHeader = filterable || Boolean(toolbar) || Boolean(statusBadge);

  return (
    <div
      data-slot="log-viewer"
      className={cn(
        "group relative flex h-full min-h-0 flex-col overflow-hidden bg-surface",
        !flush && "rounded-[10px] border border-border",
        className,
      )}
    >
      {showHeader && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card/70 px-3 py-1.5">
          {filterable && (
            <div className="relative flex min-w-36 flex-1 items-center">
              <SearchIcon className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
              <input
                type="text"
                value={activeQuery}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={filterPlaceholder}
                aria-label={filterPlaceholder}
                className="h-7 w-full rounded-md border border-input bg-card pr-7 pl-7 text-xs text-foreground placeholder:text-muted-foreground/75 outline-none transition-colors hover:border-border-strong focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/45 dark:bg-white/[0.03]"
              />
              {activeQuery && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label="Clear log filter"
                  className="absolute right-1.5 inline-flex size-4 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-3" />
                </button>
              )}
            </div>
          )}
          {filterable && activeQuery && (
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
              {visibleLines.length}/{lines.length}
            </span>
          )}
          {statusBadge}
          {toolbar}
          <button
            type="button"
            onClick={() => setWrapLines((v) => !v)}
            aria-label={wrapLines ? "Disable line wrap" : "Enable line wrap"}
            aria-pressed={wrapLines}
            title={wrapLines ? "Line wrap: on" : "Line wrap: off"}
            className={cn(
              "inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border transition-colors",
              wrapLines
                ? "border-border-strong bg-muted text-foreground"
                : "border-border bg-card text-muted-foreground hover:text-foreground",
            )}
          >
            <WrapTextIcon className="size-3.5" />
          </button>
          {copyable && visibleLines.length > 0 && (
            <button
              type="button"
              onClick={() => {
                void handleCopy();
              }}
              aria-label="Copy logs"
              title={copied ? "Copied" : "Copy logs"}
              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground"
            >
              {copied ? (
                <CheckIcon className="size-3.5 text-severity-success-text" />
              ) : (
                <CopyIcon className="size-3.5" />
              )}
            </button>
          )}
        </div>
      )}

      {!showHeader && copyable && visibleLines.length > 0 && (
        <button
          type="button"
          onClick={() => {
            void handleCopy();
          }}
          aria-label="Copy logs"
          title={copied ? "Copied" : "Copy logs"}
          className="absolute top-2.5 right-3 z-10 inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-border bg-card/90 text-muted-foreground shadow-xs backdrop-blur-xs transition-colors hover:border-border-strong hover:text-foreground"
        >
          {copied ? (
            <CheckIcon className="size-3.5 text-severity-success-text" />
          ) : (
            <CopyIcon className="size-3.5" />
          )}
        </button>
      )}

      {isLoading ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>{loadingMessage}</span>
        </div>
      ) : error ? (
        <div className="flex flex-1 items-center justify-center px-4 text-center text-xs text-severity-critical-text">
          {error}
        </div>
      ) : visibleLines.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          {activeQuery ? "No logs match the current filter." : emptyMessage}
        </div>
      ) : (
        <ScrollArea
          ref={scrollRef}
          onScroll={handleScroll}
          className="min-h-0 flex-1"
        >
          <div
            className={cn(
              "space-y-0.5 py-2.5 font-mono text-[11.5px] leading-[1.58]",
              flush ? "px-5" : "px-3.5",
              !wrapLines && "w-max min-w-full",
            )}
          >
            {visibleLines.map((line, i) => (
              <div
                key={
                  line.id ?? `${line.timestamp ?? ""}-${line.source ?? ""}-${i}`
                }
                className={cn(
                  "-mx-1.5 flex gap-3 rounded px-1.5 py-[1px] transition-colors hover:bg-foreground/[0.035]",
                  wrapLines ? "break-words" : "whitespace-pre",
                )}
              >
                {showTimestamps && (
                  <span className="shrink-0 text-muted-foreground/65 tabular-nums select-none">
                    {formatLogTime({ timestamp: line.timestamp })}
                  </span>
                )}
                {showSource && line.source && (
                  <span className="shrink-0 text-muted-foreground/85 select-none">
                    [{line.source}]
                  </span>
                )}
                <LogMessage message={line.message} level={line.level} />
              </div>
            ))}
          </div>
        </ScrollArea>
      )}

      {!isFollowing && visibleLines.length > 0 && (
        <button
          type="button"
          onClick={jumpToBottom}
          className="absolute right-3 bottom-3 inline-flex cursor-pointer items-center gap-1 rounded-full border border-border bg-background/95 px-2.5 py-1 text-[11px] font-medium text-foreground shadow-sm backdrop-blur-xs transition-all hover:bg-accent animate-in fade-in-0 slide-in-from-bottom-1 duration-150"
        >
          <ArrowDownIcon className="size-3" />
          Jump to bottom
        </button>
      )}
    </div>
  );
}

export const logViewer = {
  formatTime: formatLogTime,
  filter: filterLogs,
  serialize: serializeLogs,
};

export { LogViewer };
