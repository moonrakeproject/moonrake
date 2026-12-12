import {
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import type * as React from "react";
import { useCallback, useMemo, useState } from "react";
import { cn } from "../lib/utils";
import { Button } from "./button";
import { EmptyState } from "./empty-state";
import { Skeleton } from "./skeleton";

export type SortDirection = "asc" | "desc";

export interface DataTableSort {
  columnId: string;
  direction: SortDirection;
}

export interface DataTableColumn<T> {
  id: string;
  header: React.ReactNode;
  accessor?: (row: T) => unknown;
  cell?: (row: T, index: number) => React.ReactNode;
  sortable?: boolean;
  sortValue?: (row: T) => string | number | boolean | Date | null | undefined;
  filterable?: boolean;
  align?: "left" | "center" | "right";
  width?: string | number;
  className?: string;
  headerClassName?: string;
}

export interface DataTableProps<T> {
  data: readonly T[];
  columns: readonly DataTableColumn<T>[];
  getRowId?: (row: T, index: number) => string;
  searchable?: boolean;
  searchPlaceholder?: string;
  searchQuery?: string;
  onSearchChange?: (query: string) => void;
  filterFn?: (row: T, query: string) => boolean;
  sort?: DataTableSort | null;
  defaultSort?: DataTableSort | null;
  onSortChange?: (sort: DataTableSort | null) => void;
  pageSize?: number;
  page?: number;
  onPageChange?: (page: number) => void;
  totalRows?: number;
  selectable?: boolean;
  selectedIds?: ReadonlySet<string>;
  onSelectionChange?: (selected: Set<string>) => void;
  onRowClick?: (row: T) => void;
  toolbar?: React.ReactNode;
  isLoading?: boolean;
  loadingRows?: number;
  emptyState?: React.ReactNode;
  emptyTitle?: string;
  emptyDescription?: string;
  compact?: boolean;
  stickyHeader?: boolean;
  className?: string;
}

function toComparable(value: unknown): string | number {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return Number.isNaN(value) ? 0 : value;
  if (typeof value === "boolean") return value ? 1 : 0;
  return String(value).toLowerCase();
}

export interface FilterRowsArgs<T> {
  rows: readonly T[];
  columns: readonly DataTableColumn<T>[];
  query: string;
  filterFn?: (row: T, query: string) => boolean;
}

function filterRows<T>({
  rows,
  columns,
  query,
  filterFn,
}: FilterRowsArgs<T>): readonly T[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return rows;
  if (filterFn) {
    return rows.filter((row) => filterFn(row, trimmed));
  }
  const filterableColumns = columns.filter(
    (col) => col.filterable !== false && col.accessor !== undefined,
  );
  if (filterableColumns.length === 0) return rows;

  return rows.filter((row) =>
    filterableColumns.some((col) => {
      const value = col.accessor?.(row);
      if (value === null || value === undefined) return false;
      return String(value).toLowerCase().includes(trimmed);
    }),
  );
}

export interface SortRowsArgs<T> {
  rows: readonly T[];
  columns: readonly DataTableColumn<T>[];
  sort: DataTableSort | null;
}

function sortRows<T>({
  rows,
  columns,
  sort,
}: SortRowsArgs<T>): readonly T[] {
  if (!sort) return rows;
  const col = columns.find((c) => c.id === sort.columnId);
  if (!col) return rows;
  const getter = col.sortValue ?? col.accessor;
  if (!getter) return rows;

  const factor = sort.direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = toComparable(getter(a));
    const vb = toComparable(getter(b));
    if (typeof va === "number" && typeof vb === "number") {
      return (va - vb) * factor;
    }
    return String(va).localeCompare(String(vb), undefined, {
      numeric: true,
    }) * factor;
  });
}

export interface PaginateRowsArgs<T> {
  rows: readonly T[];
  page: number;
  pageSize: number;
}

function paginateRows<T>({
  rows,
  page,
  pageSize,
}: PaginateRowsArgs<T>): readonly T[] {
  if (pageSize <= 0) return rows;
  const start = Math.max(0, page - 1) * pageSize;
  return rows.slice(start, start + pageSize);
}

function formatCellFallback(value: unknown): React.ReactNode {
  if (value === null || value === undefined) {
    return <span className="text-muted-foreground/60">—</span>;
  }
  if (value instanceof Date) {
    return value.toLocaleString();
  }
  if (typeof value === "boolean") {
    return value ? "Yes" : "No";
  }
  return String(value);
}

const alignClass = {
  left: "text-left",
  center: "text-center",
  right: "text-right",
};

function DataTable<T>({
  data,
  columns,
  getRowId,
  searchable = false,
  searchPlaceholder = "Filter rows...",
  searchQuery: controlledSearch,
  onSearchChange,
  filterFn,
  sort: controlledSort,
  defaultSort = null,
  onSortChange,
  pageSize = 25,
  page: controlledPage,
  onPageChange,
  totalRows,
  selectable = false,
  selectedIds: controlledSelection,
  onSelectionChange,
  onRowClick,
  toolbar,
  isLoading = false,
  loadingRows = 5,
  emptyState,
  emptyTitle = "No results",
  emptyDescription,
  compact = false,
  stickyHeader = false,
  className,
}: DataTableProps<T>) {
  const [uncontrolledSearch, setUncontrolledSearch] = useState("");
  const [uncontrolledSort, setUncontrolledSort] =
    useState<DataTableSort | null>(defaultSort);
  const [uncontrolledPage, setUncontrolledPage] = useState(1);
  const [uncontrolledSelection, setUncontrolledSelection] = useState<
    Set<string>
  >(() => new Set());

  const query = controlledSearch ?? uncontrolledSearch;
  const sort = controlledSort !== undefined ? controlledSort : uncontrolledSort;
  const selectedIds = controlledSelection ?? uncontrolledSelection;

  const setQuery = useCallback(
    (next: string) => {
      if (controlledSearch === undefined) setUncontrolledSearch(next);
      onSearchChange?.(next);
      if (controlledPage === undefined) setUncontrolledPage(1);
      onPageChange?.(1);
    },
    [controlledPage, controlledSearch, onPageChange, onSearchChange],
  );

  const toggleSort = useCallback(
    (columnId: string) => {
      let next: DataTableSort | null;
      if (!sort || sort.columnId !== columnId) {
        next = { columnId, direction: "asc" };
      } else if (sort.direction === "asc") {
        next = { columnId, direction: "desc" };
      } else {
        next = null;
      }
      if (controlledSort === undefined) setUncontrolledSort(next);
      onSortChange?.(next);
    },
    [controlledSort, onSortChange, sort],
  );

  const filtered = useMemo(
    () => filterRows({ rows: data, columns, query, filterFn }),
    [columns, data, filterFn, query],
  );

  const sorted = useMemo(
    () => sortRows({ rows: filtered, columns, sort }),
    [columns, filtered, sort],
  );

  const effectiveTotal = totalRows ?? sorted.length;
  const totalPages =
    pageSize > 0 ? Math.max(1, Math.ceil(effectiveTotal / pageSize)) : 1;
  const currentPage = Math.min(
    Math.max(1, controlledPage ?? uncontrolledPage),
    totalPages,
  );

  const setPage = useCallback(
    (next: number) => {
      const bounded = Math.min(Math.max(1, next), totalPages);
      if (controlledPage === undefined) setUncontrolledPage(bounded);
      onPageChange?.(bounded);
    },
    [controlledPage, onPageChange, totalPages],
  );

  const visibleRows = useMemo(() => {
    if (totalRows !== undefined) return sorted;
    return paginateRows({ rows: sorted, page: currentPage, pageSize });
  }, [currentPage, pageSize, sorted, totalRows]);

  const resolveRowId = useCallback(
    (row: T, idx: number) =>
      getRowId ? getRowId(row, idx) : String((currentPage - 1) * Math.max(pageSize, 1) + idx),
    [currentPage, getRowId, pageSize],
  );

  const updateSelection = useCallback(
    (next: Set<string>) => {
      if (controlledSelection === undefined) {
        setUncontrolledSelection(next);
      }
      onSelectionChange?.(next);
    },
    [controlledSelection, onSelectionChange],
  );

  const visibleRowIds = useMemo(
    () => visibleRows.map((row, idx) => resolveRowId(row, idx)),
    [resolveRowId, visibleRows],
  );

  const allVisibleSelected =
    visibleRowIds.length > 0 &&
    visibleRowIds.every((id) => selectedIds.has(id));
  const someVisibleSelected =
    !allVisibleSelected && visibleRowIds.some((id) => selectedIds.has(id));

  const toggleAllVisible = useCallback(() => {
    const next = new Set(selectedIds);
    if (allVisibleSelected) {
      for (const id of visibleRowIds) next.delete(id);
    } else {
      for (const id of visibleRowIds) next.add(id);
    }
    updateSelection(next);
  }, [allVisibleSelected, selectedIds, updateSelection, visibleRowIds]);

  const toggleRowSelection = useCallback(
    (id: string) => {
      const next = new Set(selectedIds);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      updateSelection(next);
    },
    [selectedIds, updateSelection],
  );

  const cellPad = compact ? "px-3 py-2" : "px-3.5 py-2.5";
  const showToolbar = searchable || Boolean(toolbar) || (selectable && selectedIds.size > 0);
  const startItem =
    effectiveTotal === 0 ? 0 : (currentPage - 1) * pageSize + 1;
  const endItem =
    pageSize > 0
      ? Math.min(currentPage * pageSize, effectiveTotal)
      : effectiveTotal;

  return (
    <div
      data-slot="data-table"
      className={cn(
        "flex flex-col overflow-hidden rounded-[10px] border border-border bg-card shadow-[0_1px_2px_rgba(14,22,23,0.03)] dark:shadow-[0_2px_10px_-4px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.04)]",
        className,
      )}
    >
      {showToolbar && (
        <div className="flex flex-wrap items-center gap-2 border-b border-border bg-surface/65 px-3.5 py-2.5">
          {searchable && (
            <div className="relative flex min-w-44 flex-1 items-center sm:max-w-xs">
              <SearchIcon className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                className="h-8 w-full rounded-md border border-input bg-card pr-7 pl-8 text-[13px] text-foreground placeholder:text-muted-foreground/75 outline-none transition-colors hover:border-border-strong focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/45 dark:bg-white/[0.03]"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label="Clear search"
                  className="absolute right-1.5 inline-flex size-4 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-3" />
                </button>
              )}
            </div>
          )}

          {selectable && selectedIds.size > 0 && (
            <span className="text-xs font-medium text-muted-foreground tabular-nums">
              {selectedIds.size} selected
            </span>
          )}

          {toolbar && (
            <div className="ml-auto flex items-center gap-2">{toolbar}</div>
          )}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse text-left text-[13px]">
          <thead
            className={cn(
              "border-b border-border bg-surface/75 font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground/85",
              stickyHeader && "sticky top-0 z-10 backdrop-blur-xs",
            )}
          >
            <tr>
              {selectable && (
                <th className={cn("w-9", cellPad)}>
                  <input
                    type="checkbox"
                    aria-label="Select all rows"
                    checked={allVisibleSelected}
                    ref={(el) => {
                      if (el) el.indeterminate = someVisibleSelected;
                    }}
                    onChange={toggleAllVisible}
                    className="size-3.5 cursor-pointer rounded border-border accent-primary"
                  />
                </th>
              )}
              {columns.map((col) => {
                const isSorted = sort?.columnId === col.id;
                const align = col.align ?? "left";
                const canSort = Boolean(col.sortable);
                return (
                  <th
                    key={col.id}
                    scope="col"
                    aria-sort={
                      isSorted
                        ? sort?.direction === "asc"
                          ? "ascending"
                          : "descending"
                        : undefined
                    }
                    style={col.width !== undefined ? { width: col.width } : undefined}
                    className={cn(
                      "font-medium whitespace-nowrap select-none",
                      cellPad,
                      alignClass[align],
                      col.headerClassName,
                    )}
                  >
                    {canSort ? (
                      <button
                        type="button"
                        onClick={() => toggleSort(col.id)}
                        className={cn(
                          "inline-flex min-h-6 cursor-pointer items-center gap-1 py-0.5 font-medium text-muted-foreground transition-colors hover:text-foreground",
                          align === "right" && "flex-row-reverse",
                        )}
                      >
                        <span>{col.header}</span>
                        {isSorted ? (
                          sort?.direction === "asc" ? (
                            <ArrowUpIcon className="size-3 text-foreground" />
                          ) : (
                            <ArrowDownIcon className="size-3 text-foreground" />
                          )
                        ) : (
                          <ArrowUpDownIcon className="size-3 opacity-45" />
                        )}
                      </button>
                    ) : (
                      col.header
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody className="divide-y divide-border">
            {isLoading ? (
              Array.from({ length: loadingRows }).map((_, rIdx) => (
                <tr key={`skeleton-${rIdx}`}>
                  {selectable && (
                    <td className={cellPad}>
                      <Skeleton className="size-3.5 rounded" />
                    </td>
                  )}
                  {columns.map((col, cIdx) => (
                    <td
                      key={col.id}
                      className={cn(
                        cellPad,
                        alignClass[col.align ?? "left"],
                      )}
                    >
                      <Skeleton
                        className={cn(
                          "h-3.5",
                          col.align === "right"
                            ? "ml-auto w-14"
                            : cIdx === 0
                              ? "w-4/5"
                              : cIdx % 2 === 1
                                ? "w-2/3"
                                : "w-1/2",
                        )}
                      />
                    </td>
                  ))}
                </tr>
              ))
            ) : visibleRows.length === 0 ? (
              <tr>
                <td colSpan={columns.length + (selectable ? 1 : 0)}>
                  {emptyState ?? (
                    <EmptyState
                      compact
                      title={query ? "No matching rows" : emptyTitle}
                      description={
                        query
                          ? "Try adjusting your filter query."
                          : emptyDescription
                      }
                    />
                  )}
                </td>
              </tr>
            ) : (
              visibleRows.map((row, idx) => {
                const rowId = resolveRowId(row, idx);
                const isSelected = selectable && selectedIds.has(rowId);
                return (
                  <tr
                    key={rowId}
                    data-selected={isSelected || undefined}
                    onClick={onRowClick ? () => onRowClick(row) : undefined}
                    className={cn(
                      "transition-colors hover:bg-muted/35 dark:hover:bg-white/[0.025]",
                      isSelected && "bg-primary/[0.05]",
                      onRowClick && "cursor-pointer",
                    )}
                  >
                    {selectable && (
                      <td
                        className={cellPad}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          aria-label={`Select row ${rowId}`}
                          checked={isSelected}
                          onChange={() => toggleRowSelection(rowId)}
                          className="size-3.5 cursor-pointer rounded border-border accent-primary"
                        />
                      </td>
                    )}
                    {columns.map((col) => {
                      const align = col.align ?? "left";
                      const rendered = col.cell
                        ? col.cell(row, idx)
                        : formatCellFallback(col.accessor?.(row));
                      return (
                        <td
                          key={col.id}
                          className={cn(
                            "text-foreground",
                            cellPad,
                            alignClass[align],
                            col.className,
                          )}
                        >
                          {rendered}
                        </td>
                      );
                    })}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {pageSize > 0 && effectiveTotal > 0 && (
        <div className="flex items-center justify-between gap-2 border-t border-border bg-surface/50 px-3 py-1.5 text-xs text-muted-foreground">
          <span className="tabular-nums">
            Showing {startItem}–{endItem} of {effectiveTotal}
          </span>
          {totalPages > 1 && (
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="icon-xs"
                isDisabled={currentPage <= 1}
                onPress={() => setPage(currentPage - 1)}
                aria-label="Previous page"
              >
                <ChevronLeftIcon className="size-3.5" />
              </Button>
              <span className="px-1.5 tabular-nums">
                {currentPage} / {totalPages}
              </span>
              <Button
                variant="outline"
                size="icon-xs"
                isDisabled={currentPage >= totalPages}
                onPress={() => setPage(currentPage + 1)}
                aria-label="Next page"
              >
                <ChevronRightIcon className="size-3.5" />
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export const dataTable = {
  filterRows,
  sortRows,
  paginateRows,
};

export { DataTable };
