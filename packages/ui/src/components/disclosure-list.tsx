import { ChevronRightIcon } from "lucide-react";
import type * as React from "react";
import { cn } from "../lib/utils";

function DisclosureList({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="disclosure-list"
      className={cn(
        "divide-y divide-border overflow-hidden rounded-lg border border-border bg-card",
        className,
      )}
      {...props}
    />
  );
}

export interface DisclosureItemProps
  extends Omit<React.ComponentProps<"div">, "title"> {
  leading?: React.ReactNode;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  badge?: React.ReactNode;
  description?: React.ReactNode;
  meta?: React.ReactNode;
  expanded: boolean;
  collapsible?: boolean;
  onToggle?: () => void;
}

function DisclosureItem({
  leading,
  title,
  subtitle,
  badge,
  description,
  meta,
  expanded,
  collapsible = true,
  onToggle,
  className,
  children,
  ...props
}: DisclosureItemProps) {
  const canToggle = collapsible && Boolean(onToggle);

  const headerContent = (
    <>
      <div className="flex min-w-0 items-start gap-3">
        {leading && <div className="mt-0.5 shrink-0">{leading}</div>}
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13.5px] font-medium text-foreground">
              {title}
            </span>
            {subtitle && (
              <span className="font-mono text-[11px] text-muted-foreground/80">
                {subtitle}
              </span>
            )}
            {badge}
          </div>
          {description && (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {description}
            </p>
          )}
        </div>
      </div>

      {(meta || canToggle) && (
        <div className="flex shrink-0 items-center gap-3 self-end sm:self-center">
          {meta && (
            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground tabular-nums">
              {meta}
            </div>
          )}
          {canToggle && (
            <ChevronRightIcon
              aria-hidden="true"
              className={cn(
                "size-4 shrink-0 text-muted-foreground/75 transition-transform duration-150",
                expanded && "rotate-90 text-foreground",
              )}
            />
          )}
        </div>
      )}
    </>
  );

  return (
    <div
      data-slot="disclosure-item"
      data-state={expanded ? "open" : "closed"}
      className={cn("min-w-0", className)}
      {...props}
    >
      {canToggle ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
          className="flex w-full cursor-pointer flex-col gap-2 px-4 py-3 text-left transition-colors outline-none hover:bg-muted/25 focus-visible:bg-muted/35 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
        >
          {headerContent}
        </button>
      ) : (
        <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          {headerContent}
        </div>
      )}

      {expanded && children && (
        <div
          data-slot="disclosure-content"
          className="border-t border-border bg-surface/55 px-4 py-4"
        >
          {children}
        </div>
      )}
    </div>
  );
}

export { DisclosureItem, DisclosureList };
