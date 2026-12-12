import {
  ActionButton,
  EmptyState,
  Input,
  Skeleton,
  StatusBadge,
  Tooltip,
  TooltipTrigger,
} from "@moonrake/ui";
import {
  LockSimple,
  MagnifyingGlass,
  Trash,
  User,
  UsersThree,
  X,
} from "@phosphor-icons/react";
import type * as React from "react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import type * as api from "@/lib/api";
import { cn } from "@/lib/utils";
import { getBuiltinRoleMeta } from "./roles";

const FILTER_THRESHOLD = 6;

const FRAMED_CONTAINER_CLASS =
  "overflow-hidden rounded-[10px] border border-border bg-card shadow-[0_1px_2px_rgba(14,22,23,0.03)] dark:shadow-[0_2px_10px_-4px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.04)]";

export interface BindingsTableArgs {
  bindings: readonly api.AccessBinding[];
  isLoading?: boolean;
  canManage: boolean;
  showOrigin?: boolean;
  embedded?: boolean;
  emptyTitle?: string;
  emptyDescription?: string;
  emptyState?: React.ReactNode;
  className?: string;
  onDelete: (binding: api.AccessBinding) => Promise<void>;
}

function bindingMatchesQuery(
  binding: api.AccessBinding,
  normalizedQuery: string,
): boolean {
  if (binding.name.toLowerCase().includes(normalizedQuery)) {
    return true;
  }
  if (binding.roleName.toLowerCase().includes(normalizedQuery)) {
    return true;
  }
  const roleMeta = getBuiltinRoleMeta(binding.roleName);
  if (roleMeta && roleMeta.label.toLowerCase().includes(normalizedQuery)) {
    return true;
  }
  if (binding.action) {
    const actionText = `${binding.action.plugin}/${binding.action.action}`;
    if (
      actionText.toLowerCase().includes(normalizedQuery) ||
      "action".includes(normalizedQuery)
    ) {
      return true;
    }
  }
  return binding.subjects.some(
    (subject) =>
      subject.name.toLowerCase().includes(normalizedQuery) ||
      subject.kind.toLowerCase().includes(normalizedQuery),
  );
}

function GrantBadge({ binding }: { binding: api.AccessBinding }) {
  if (binding.action) {
    return (
      <span className="inline-flex items-center gap-2">
        <StatusBadge tone="info" size="sm">
          Action
        </StatusBadge>
        <span className="font-mono text-[12px] text-foreground">
          {binding.action.plugin}/{binding.action.action}
        </span>
      </span>
    );
  }

  const meta = getBuiltinRoleMeta(binding.roleName);
  if (meta) {
    return (
      <TooltipTrigger delay={200}>
        <span className="inline-flex">
          <StatusBadge tone={meta.tone} size="sm">
            {meta.label}
          </StatusBadge>
        </span>
        <Tooltip placement="top">
          <span className="font-mono">{binding.roleName}</span>
        </Tooltip>
      </TooltipTrigger>
    );
  }

  return (
    <StatusBadge tone="neutral" size="sm" className="font-mono">
      {binding.roleName}
    </StatusBadge>
  );
}

export function BindingsTable({
  bindings,
  isLoading = false,
  canManage,
  showOrigin = false,
  embedded = false,
  emptyTitle = "No access bindings",
  emptyDescription = "Add a binding to grant users or groups access.",
  emptyState,
  className,
  onDelete,
}: BindingsTableArgs) {
  const [query, setQuery] = useState("");
  const showFilter = !isLoading && bindings.length > FILTER_THRESHOLD;
  const normalizedQuery = showFilter ? query.trim().toLowerCase() : "";

  const visibleBindings = useMemo(() => {
    if (!normalizedQuery) return bindings;
    return bindings.filter((binding) =>
      bindingMatchesQuery(binding, normalizedQuery),
    );
  }, [bindings, normalizedQuery]);

  const containerClass = cn(
    embedded ? "divide-y divide-border" : cn(FRAMED_CONTAINER_CLASS, "divide-y divide-border"),
    className,
  );

  if (isLoading) {
    return (
      <div className={containerClass}>
        {Array.from({ length: 3 }).map((_, idx) => (
          <div
            key={idx}
            className="flex flex-col gap-2 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="space-y-2">
              <div className="flex items-center gap-2.5">
                <Skeleton className="h-5 w-16 rounded-full" />
                <Skeleton className="h-4 w-36 rounded" />
                <Skeleton className="h-4 w-24 rounded" />
              </div>
              <Skeleton className="h-3 w-44 rounded" />
            </div>
            <Skeleton className="size-6 rounded-md" />
          </div>
        ))}
      </div>
    );
  }

  if (bindings.length === 0) {
    return (
      <div className={containerClass}>
        {emptyState ?? (
          <EmptyState
            compact
            title={emptyTitle}
            description={emptyDescription}
          />
        )}
      </div>
    );
  }

  return (
    <div className={containerClass}>
      {showFilter && (
        <div className="flex items-center justify-between gap-3 px-4 py-2.5">
          <div className="relative flex-1 sm:max-w-xs">
            <MagnifyingGlass
              weight="regular"
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              inputSize="sm"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter subjects, roles, or bindings..."
              aria-label="Filter access bindings"
              className="pl-8 pr-7 text-xs"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear filter"
                className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-muted-foreground transition-colors hover:text-foreground"
              >
                <X weight="regular" className="size-3.5" />
              </button>
            )}
          </div>
          {normalizedQuery && (
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
              {visibleBindings.length} of {bindings.length}
            </span>
          )}
        </div>
      )}

      {visibleBindings.length === 0 ? (
        <EmptyState
          compact
          title="No matching bindings"
          description="Try a different subject, role, or binding name."
        />
      ) : (
        visibleBindings.map((row) => {
          const rowKey = `${row.scope}:${row.environment ?? ""}:${row.name}`;
          const showInheritedOrigin = showOrigin && row.propagated;
          const showBindingName =
            Boolean(row.name) && row.name !== row.propagatedFrom;
          const showMetaLine = showInheritedOrigin || showBindingName;

          return (
            <div
              key={rowKey}
              className="flex flex-col gap-2 px-4 py-3.5 transition-colors hover:bg-muted/25 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <GrantBadge binding={row} />

                  {row.subjects.length === 0 ? (
                    <span className="text-xs text-muted-foreground">
                      No subjects
                    </span>
                  ) : (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      {row.subjects.map((subject) => (
                        <span
                          key={`${subject.kind}:${subject.name}`}
                          title={`${subject.kind}: ${subject.name}`}
                          className="inline-flex min-w-0 items-center gap-1.5"
                        >
                          {subject.kind === "Group" ? (
                            <UsersThree
                              weight="regular"
                              aria-label="Group"
                              className="size-3.5 shrink-0 text-muted-foreground/80"
                            />
                          ) : (
                            <User
                              weight="regular"
                              aria-label="User"
                              className="size-3.5 shrink-0 text-muted-foreground/80"
                            />
                          )}
                          <span className="truncate font-mono text-[12.5px] text-foreground">
                            {subject.name}
                          </span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {showMetaLine && (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-muted-foreground">
                    {showInheritedOrigin && (
                      <span
                        data-testid="binding-inherited-badge"
                        title={
                          row.propagatedFrom
                            ? `Inherited from project binding ${row.propagatedFrom}`
                            : "Inherited from project"
                        }
                      >
                        Inherited from project
                        {row.propagatedFrom ? (
                          <>
                            {" "}
                            <span className="font-mono text-[11px] text-muted-foreground/80">
                              ({row.propagatedFrom})
                            </span>
                          </>
                        ) : null}
                      </span>
                    )}
                    {showInheritedOrigin && showBindingName && (
                      <span aria-hidden="true" className="text-border-strong">
                        ·
                      </span>
                    )}
                    {showBindingName && (
                      <span className="truncate font-mono text-[11px] text-muted-foreground/80">
                        {row.name}
                      </span>
                    )}
                  </div>
                )}
              </div>

              {(row.propagated || canManage) && (
                <div className="flex shrink-0 items-center gap-2 sm:pl-4">
                  {row.propagated ? (
                    <TooltipTrigger delay={200}>
                      <span
                        aria-label={`Cannot delete inherited binding ${row.name}`}
                        data-testid="binding-delete-disabled"
                        className="inline-flex cursor-default items-center gap-1 font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground/75"
                      >
                        <LockSimple weight="regular" className="size-3.5" />
                        <span>Inherited</span>
                      </span>
                      <Tooltip placement="left">
                        Inherited from project — remove the project binding
                        instead
                      </Tooltip>
                    </TooltipTrigger>
                  ) : (
                    <ActionButton
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Delete binding ${row.name}`}
                      className="text-muted-foreground hover:text-destructive"
                      data-testid="binding-delete-button"
                      icon={<Trash weight="regular" className="size-3.5" />}
                      confirm={{
                        title: "Delete access binding?",
                        description: `This removes ${row.name} and revokes the access it grants.`,
                        confirmLabel: "Delete",
                      }}
                      onAction={async () => {
                        await onDelete(row);
                        toast.success(`Removed binding ${row.name}`);
                      }}
                      onError={(err) =>
                        toast.error(
                          err instanceof Error
                            ? err.message
                            : "Failed to remove binding",
                        )
                      }
                    />
                  )}
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
