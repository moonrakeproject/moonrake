import type * as React from "react";
import { cn } from "../lib/utils";

export interface SectionCardProps extends React.ComponentProps<"section"> {
  tone?: "default" | "muted";
}

function SectionCard({
  tone = "default",
  className,
  ...props
}: SectionCardProps) {
  return (
    <section
      data-slot="section-card"
      className={cn(
        "overflow-hidden rounded-[10px] border border-border",
        tone === "default"
          ? "bg-card shadow-[0_1px_2px_rgba(14,22,23,0.03)] dark:shadow-[0_2px_10px_-4px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.04)]"
          : "bg-surface/70",
        className,
      )}
      {...props}
    />
  );
}

export interface SectionCardHeaderProps
  extends Omit<React.ComponentProps<"div">, "title"> {
  eyebrow?: React.ReactNode;
  title?: React.ReactNode;
  badge?: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
}

function SectionCardHeader({
  eyebrow,
  title,
  badge,
  description,
  action,
  children,
  className,
  ...props
}: SectionCardHeaderProps) {
  return (
    <div
      data-slot="section-card-header"
      className={cn(
        "flex flex-col gap-2 border-b border-border px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between",
        className,
      )}
      {...props}
    >
      {children ?? (
        <>
          <div className="min-w-0 space-y-0.5">
            {eyebrow && (
              <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
                {eyebrow}
              </div>
            )}
            {title && (
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[14px] font-medium tracking-[-0.014em] text-foreground">
                  {title}
                </h2>
                {badge}
              </div>
            )}
            {description && (
              <p className="text-xs leading-relaxed text-muted-foreground">
                {description}
              </p>
            )}
          </div>
          {action && (
            <div className="flex shrink-0 items-center gap-2">{action}</div>
          )}
        </>
      )}
    </div>
  );
}

function SectionCardContent({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="section-card-content"
      className={cn("p-5", className)}
      {...props}
    />
  );
}

function SectionCardFooter({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="section-card-footer"
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 border-t border-border bg-surface/65 px-5 py-3",
        className,
      )}
      {...props}
    />
  );
}

export {
  SectionCard,
  SectionCardContent,
  SectionCardFooter,
  SectionCardHeader,
};
