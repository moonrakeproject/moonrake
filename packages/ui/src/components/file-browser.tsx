import {
  ChevronRightIcon,
  DownloadIcon,
  FileIcon,
  FolderIcon,
  HomeIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";
import type * as React from "react";
import { useMemo, useState } from "react";
import { cn } from "../lib/utils";
import { Button } from "./button";
import { EmptyState } from "./empty-state";
import { Skeleton } from "./skeleton";

export interface FileEntry {
  key: string;
  name: string;
  isDirectory: boolean;
  size?: number;
  lastModified?: string | Date;
  contentType?: string;
}

export interface FileBreadcrumb {
  label: string;
  prefix: string;
}

export interface FileBrowserProps {
  entries: readonly FileEntry[];
  prefix: string;
  onNavigate: (prefix: string) => void;
  rootLabel?: string;
  onSelect?: (entry: FileEntry) => void;
  onDownload?: (entry: FileEntry) => void;
  onDelete?: (entry: FileEntry) => void;
  renderActions?: (entry: FileEntry) => React.ReactNode;
  searchable?: boolean;
  isLoading?: boolean;
  emptyTitle?: string;
  emptyDescription?: string;
  toolbar?: React.ReactNode;
  className?: string;
}

export interface FormatBytesArgs {
  bytes: number;
}

function formatBytes({ bytes }: FormatBytesArgs): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  const unit = units[unitIdx] ?? "TB";
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${unit}`;
}

export interface ParseBreadcrumbsArgs {
  prefix: string;
}

function parseBreadcrumbs({ prefix }: ParseBreadcrumbsArgs): FileBreadcrumb[] {
  const cleaned = prefix.replace(/^\/+|\/+$/g, "");
  if (!cleaned) return [];
  const parts = cleaned.split("/").filter(Boolean);
  const crumbs: FileBreadcrumb[] = [];
  let acc = "";
  for (const part of parts) {
    acc = `${acc}${part}/`;
    crumbs.push({ label: part, prefix: acc });
  }
  return crumbs;
}

function formatModified(value: string | Date | undefined): string {
  if (!value) return "—";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function FileBrowser({
  entries,
  prefix,
  onNavigate,
  rootLabel = "Root",
  onSelect,
  onDownload,
  onDelete,
  renderActions,
  searchable = true,
  isLoading = false,
  emptyTitle = "No files in this directory",
  emptyDescription = "Upload files or navigate to another prefix.",
  toolbar,
  className,
}: FileBrowserProps) {
  const [search, setSearch] = useState("");

  const breadcrumbs = useMemo(
    () => parseBreadcrumbs({ prefix }),
    [prefix],
  );

  const visibleEntries = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = q
      ? entries.filter((entry) => entry.name.toLowerCase().includes(q))
      : entries;
    return [...list].sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [entries, search]);

  const hasActions = Boolean(onDownload || onDelete || renderActions);

  return (
    <div
      data-slot="file-browser"
      className={cn(
        "flex flex-col overflow-hidden rounded-lg border border-border bg-card",
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border bg-surface/60 px-3 py-2">
        <nav
          aria-label="Path breadcrumbs"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto text-xs"
        >
          <button
            type="button"
            onClick={() => onNavigate("")}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <HomeIcon className="size-3.5" />
            <span>{rootLabel}</span>
          </button>
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1;
            return (
              <div
                key={crumb.prefix}
                className="flex shrink-0 items-center gap-1"
              >
                <ChevronRightIcon className="size-3 text-muted-foreground/60" />
                <button
                  type="button"
                  onClick={() => onNavigate(crumb.prefix)}
                  aria-current={isLast ? "page" : undefined}
                  className={cn(
                    "cursor-pointer rounded px-1.5 py-0.5 transition-colors hover:bg-muted",
                    isLast
                      ? "font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {crumb.label}
                </button>
              </div>
            );
          })}
        </nav>

        {searchable && (
          <div className="relative flex w-44 items-center">
            <SearchIcon className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter files..."
              aria-label="Filter files"
              className="h-7 w-full rounded-md border border-input bg-background pr-2 pl-7 text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
            />
          </div>
        )}

        {toolbar && <div className="flex items-center gap-1.5">{toolbar}</div>}
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {isLoading ? (
          <div className="divide-y divide-border">
            {Array.from({ length: 5 }).map((_, i) => (
              <div
                key={`file-skel-${i}`}
                className="flex items-center gap-3 px-3 py-2.5"
              >
                <Skeleton className="size-4 rounded" />
                <Skeleton className="h-3.5 w-48" />
                <Skeleton className="ml-auto h-3.5 w-16" />
              </div>
            ))}
          </div>
        ) : visibleEntries.length === 0 ? (
          <EmptyState
            compact
            icon={<FolderIcon />}
            title={search ? "No matching files" : emptyTitle}
            description={
              search ? "Try clearing the filter." : emptyDescription
            }
          />
        ) : (
          <table className="w-full border-collapse text-left text-xs">
            <thead className="border-b border-border bg-surface/40 text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Name</th>
                <th className="w-28 px-3 py-2 text-right font-medium">Size</th>
                <th className="w-40 px-3 py-2 text-right font-medium">
                  Modified
                </th>
                {hasActions && (
                  <th className="w-24 px-3 py-2 text-right font-medium">
                    Actions
                  </th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {visibleEntries.map((entry) => (
                <tr
                  key={entry.key}
                  onClick={() => {
                    if (entry.isDirectory) {
                      onNavigate(entry.key);
                    } else {
                      onSelect?.(entry);
                    }
                  }}
                  className={cn(
                    "group/file-row transition-colors hover:bg-muted/40",
                    (entry.isDirectory || onSelect) && "cursor-pointer",
                  )}
                >
                  <td className="px-3 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      {entry.isDirectory ? (
                        <FolderIcon className="size-4 shrink-0 text-primary/80" />
                      ) : (
                        <FileIcon className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate font-mono text-foreground">
                        {entry.name}
                      </span>
                    </div>
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-muted-foreground tabular-nums">
                    {entry.isDirectory || entry.size === undefined
                      ? "—"
                      : formatBytes({ bytes: entry.size })}
                  </td>
                  <td className="px-3 py-2 text-right text-muted-foreground tabular-nums">
                    {formatModified(entry.lastModified)}
                  </td>
                  {hasActions && (
                    <td
                      className="px-3 py-1.5 text-right"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="inline-flex items-center justify-end gap-1">
                        {renderActions?.(entry)}
                        {!entry.isDirectory && onDownload && (
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Download ${entry.name}`}
                            onPress={() => onDownload(entry)}
                          >
                            <DownloadIcon className="size-3.5" />
                          </Button>
                        )}
                        {onDelete && (
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Delete ${entry.name}`}
                            className="text-muted-foreground hover:text-destructive"
                            onPress={() => onDelete(entry)}
                          >
                            <Trash2Icon className="size-3.5" />
                          </Button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

export const fileBrowser = {
  formatBytes,
  parseBreadcrumbs,
};

export { FileBrowser };
