import type * as React from "react";
import { cn } from "../lib/utils";
import { CopyButton } from "./controls";

export interface PropertyListProps extends React.ComponentProps<"dl"> {
  framed?: boolean;
}

function PropertyList({
  framed = false,
  className,
  ...props
}: PropertyListProps) {
  return (
    <dl
      data-slot="property-list"
      data-framed={framed ? "true" : "false"}
      className={cn(
        "group/property-list divide-y divide-border text-xs",
        framed && "overflow-hidden rounded-lg border border-border bg-card",
        className,
      )}
      {...props}
    />
  );
}

export interface PropertyRowProps extends React.ComponentProps<"div"> {
  label: React.ReactNode;
  mono?: boolean;
  muted?: boolean;
  copyValue?: string;
  copyTitle?: string;
  valueTitle?: string;
}

function PropertyRow({
  label,
  mono = false,
  muted = false,
  copyValue,
  copyTitle,
  valueTitle,
  className,
  children,
  ...props
}: PropertyRowProps) {
  return (
    <div
      data-slot="property-row"
      className={cn(
        "grid min-h-11 grid-cols-1 gap-1 py-2 sm:grid-cols-[140px_minmax(0,1fr)] sm:items-center sm:gap-4 group-data-[framed=true]/property-list:px-4",
        className,
      )}
      {...props}
    >
      <dt className="font-medium text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 items-center justify-between gap-2">
        <span
          title={valueTitle}
          className={cn(
            "min-w-0",
            mono && "truncate font-mono",
            muted ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {children}
        </span>
        {copyValue !== undefined && (
          <CopyButton
            value={copyValue}
            title={copyTitle ?? "Copy value"}
            className="shrink-0"
          />
        )}
      </dd>
    </div>
  );
}

export { PropertyList, PropertyRow };
