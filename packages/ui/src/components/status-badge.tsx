import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "../lib/utils";

export type StatusTone =
  | "neutral"
  | "success"
  | "info"
  | "warning"
  | "critical";

const statusBadgeVariants = cva(
  "inline-flex shrink-0 items-center gap-1.5 rounded-[4px] font-medium whitespace-nowrap transition-colors",
  {
    variants: {
      variant: {
        pill: "",
        plain: "",
      },
      tone: {
        neutral: "bg-muted/60 text-muted-foreground",
        success: "bg-severity-success/[0.10] text-foreground",
        info: "bg-severity-info/[0.10] text-foreground",
        warning: "bg-severity-warning/[0.11] text-foreground",
        critical: "bg-severity-critical/[0.11] text-severity-critical-text",
      },
      size: {
        sm: "h-5 px-1.5 text-[11px] leading-none",
        default: "h-6 px-2 text-xs leading-none",
      },
    },
    defaultVariants: {
      variant: "plain",
      tone: "neutral",
      size: "default",
    },
  },
);

export interface StatusBadgeProps
  extends Omit<React.ComponentProps<"span">, "children">,
    VariantProps<typeof statusBadgeVariants> {
  variant?: "pill" | "plain";
  tone?: StatusTone;
  dot?: boolean;
  pulse?: boolean;
  children?: React.ReactNode;
}

function StatusBadge({
  variant = "plain",
  tone = "neutral",
  size = "default",
  dot: _dot,
  pulse = false,
  className,
  children,
  ...props
}: StatusBadgeProps) {
  return (
    <span
      data-slot="status-badge"
      data-tone={tone}
      data-variant={variant}
      className={cn(
        statusBadgeVariants({ variant, tone, size }),
        pulse && "animate-pulse",
        className,
      )}
      {...props}
    >
      {children}
    </span>
  );
}

export { StatusBadge, statusBadgeVariants };
