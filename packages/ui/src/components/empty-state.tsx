import type * as React from "react";
import { cn } from "../lib/utils";

export interface EmptyStateProps extends React.ComponentProps<"div"> {
  icon?: React.ReactNode;
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  compact?: boolean;
  framed?: boolean;
}

function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
  framed = false,
  className,
  ...props
}: EmptyStateProps) {
  return (
    <div
      data-slot="empty-state"
      className={cn(
        "flex flex-col items-center justify-center text-center",
        compact ? "gap-2 px-4 py-8" : "gap-2.5 px-6 py-12",
        framed && "rounded-lg border border-border bg-card",
        className,
      )}
      {...props}
    >
      {icon && (
        <div className="text-muted-foreground/65 [&_svg]:size-5">{icon}</div>
      )}
      <div className="max-w-sm space-y-1">
        <p className="text-[13.5px] font-medium tracking-[-0.01em] text-foreground">
          {title}
        </p>
        {description && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      {action && <div className="mt-1 flex items-center gap-2">{action}</div>}
    </div>
  );
}

export { EmptyState };
