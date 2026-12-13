import type * as React from "react";
import { cn } from "../lib/utils";

export interface PageHeaderProps
  extends Omit<React.ComponentProps<"div">, "title"> {
  breadcrumb?: React.ReactNode;
  eyebrow?: React.ReactNode;
  leading?: React.ReactNode;
  title: React.ReactNode;
  badge?: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  tabs?: React.ReactNode;
  bordered?: boolean;
}

function PageHeader({
  breadcrumb,
  eyebrow,
  leading,
  title,
  badge,
  description,
  actions,
  tabs,
  bordered = true,
  className,
  ...props
}: PageHeaderProps) {
  return (
    <header
      data-slot="page-header"
      className={cn(
        tabs ? "space-y-4" : "space-y-3",
        bordered && "border-b border-border",
        bordered && !tabs && "pb-6",
        className,
      )}
      {...props}
    >
      <div className="space-y-3">
        {breadcrumb}
        <div
          className={cn(
            "flex flex-col gap-3 sm:flex-row sm:justify-between",
            leading ? "sm:items-start" : "sm:items-end",
          )}
        >
          <div
            className={cn("flex min-w-0", leading ? "items-start gap-4" : "")}
          >
            {leading && <div className="shrink-0">{leading}</div>}
            <div className="min-w-0 space-y-1">
              {eyebrow && (
                <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
                  {eyebrow}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[24px] font-semibold leading-tight tracking-[-0.028em] text-foreground">
                  {title}
                </h1>
                {badge}
              </div>
              {description && (
                <p className="max-w-2xl text-[13px] leading-relaxed text-muted-foreground">
                  {description}
                </p>
              )}
            </div>
          </div>
          {actions && (
            <div className="flex shrink-0 items-center gap-2">{actions}</div>
          )}
        </div>
      </div>
      {tabs}
    </header>
  );
}

export { PageHeader };
