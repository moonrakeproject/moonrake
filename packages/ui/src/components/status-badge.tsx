import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "../lib/utils";

export type StatusTone = "neutral" | "success" | "info" | "warning" | "critical";

const statusBadgeVariants = cva(
  "inline-flex shrink-0 items-center gap-1.5 rounded-full border font-medium whitespace-nowrap transition-colors",
  {
    variants: {
      tone: {
        neutral: "border-border bg-muted/60 text-muted-foreground",
        success:
          "border-severity-success/25 bg-severity-success/10 text-severity-success-text",
        info: "border-severity-info/25 bg-severity-info/10 text-severity-info-text",
        warning:
          "border-severity-warning/30 bg-severity-warning/10 text-severity-warning-text",
        critical:
          "border-severity-critical/25 bg-severity-critical/10 text-severity-critical-text",
      },
      size: {
        sm: "h-5 px-2 text-[11px] leading-none",
        default: "h-6 px-2.5 text-xs leading-none",
      },
    },
    defaultVariants: {
      tone: "neutral",
      size: "default",
    },
  },
);

const dotToneClass: Record<StatusTone, string> = {
  neutral: "bg-muted-foreground/70",
  success: "bg-severity-success",
  info: "bg-severity-info",
  warning: "bg-severity-warning",
  critical: "bg-severity-critical",
};

export interface StatusBadgeProps
  extends Omit<React.ComponentProps<"span">, "children">,
    VariantProps<typeof statusBadgeVariants> {
  tone?: StatusTone;
  dot?: boolean;
  pulse?: boolean;
  children?: React.ReactNode;
}

function StatusBadge({
  tone = "neutral",
  size = "default",
  dot = false,
  pulse = false,
  className,
  children,
  ...props
}: StatusBadgeProps) {
  return (
    <span
      data-slot="status-badge"
      data-tone={tone}
      className={cn(statusBadgeVariants({ tone, size }), className)}
      {...props}
    >
      {dot && (
        <span className="relative flex size-1.5 shrink-0">
          {pulse && (
            <span
              className={cn(
                "absolute inline-flex size-full animate-ping rounded-full opacity-70",
                dotToneClass[tone],
              )}
            />
          )}
          <span
            className={cn(
              "relative inline-flex size-1.5 rounded-full",
              dotToneClass[tone],
            )}
          />
        </span>
      )}
      {children}
    </span>
  );
}

export { StatusBadge, statusBadgeVariants };
