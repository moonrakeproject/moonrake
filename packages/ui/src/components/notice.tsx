import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "../lib/utils";
import type { StatusTone } from "./status-badge";

const noticeVariants = cva(
  "flex flex-col gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between",
  {
    variants: {
      tone: {
        neutral: "border-border bg-muted/45 text-foreground",
        info: "border-severity-info/25 bg-severity-info/10 text-severity-info-text",
        success:
          "border-severity-success/25 bg-severity-success/10 text-severity-success-text",
        warning:
          "border-severity-warning/30 bg-severity-warning/10 text-severity-warning-text",
        critical:
          "border-severity-critical/30 bg-severity-critical/10 text-severity-critical-text",
      },
    },
    defaultVariants: {
      tone: "neutral",
    },
  },
);

export interface NoticeProps
  extends Omit<React.ComponentProps<"div">, "title">,
    VariantProps<typeof noticeVariants> {
  tone?: StatusTone;
  icon?: React.ReactNode;
  title?: React.ReactNode;
  action?: React.ReactNode;
}

function Notice({
  tone = "neutral",
  icon,
  title,
  action,
  className,
  children,
  ...props
}: NoticeProps) {
  const isAlert = tone === "warning" || tone === "critical";

  return (
    <div
      data-slot="notice"
      data-tone={tone}
      role={isAlert ? "alert" : "status"}
      className={cn(noticeVariants({ tone }), className)}
      {...props}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {icon && (
          <span
            aria-hidden="true"
            className={cn(
              "shrink-0 [&_svg]:size-4",
              tone === "neutral" && "text-muted-foreground",
            )}
          >
            {icon}
          </span>
        )}
        <span className="min-w-0 leading-relaxed">
          {title && <span className="font-medium">{title}</span>}
          {title && children && (
            <span className="mx-1.5 opacity-45" aria-hidden="true">
              ·
            </span>
          )}
          {children && (
            <span
              className={
                tone === "neutral" ? "text-muted-foreground" : "opacity-90"
              }
            >
              {children}
            </span>
          )}
        </span>
      </div>
      {action && (
        <div className="flex shrink-0 items-center gap-2 self-start sm:self-center">
          {action}
        </div>
      )}
    </div>
  );
}

export { Notice, noticeVariants };
