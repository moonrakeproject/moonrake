import type * as React from "react";
import { cn } from "../lib/utils";

export interface PageSectionProps
  extends Omit<React.ComponentProps<"section">, "title"> {
  eyebrow?: React.ReactNode;
  title: React.ReactNode;
  badge?: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  bordered?: boolean;
}

function PageSection({
  eyebrow,
  title,
  badge,
  description,
  action,
  bordered = true,
  className,
  children,
  ...props
}: PageSectionProps) {
  return (
    <section
      data-slot="page-section"
      className={cn(
        "grid grid-cols-1 gap-6 lg:grid-cols-[240px_minmax(0,1fr)] lg:gap-12",
        bordered && "border-t border-border pt-8",
        className,
      )}
      {...props}
    >
      <div className="space-y-1">
        {eyebrow && (
          <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
            {eyebrow}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[14.5px] font-semibold tracking-[-0.016em] text-foreground">
            {title}
          </h2>
          {badge}
        </div>
        {description && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {description}
          </p>
        )}
        {action && <div className="pt-2">{action}</div>}
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

export { PageSection };
