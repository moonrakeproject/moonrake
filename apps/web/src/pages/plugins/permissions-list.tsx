import { StatusBadge } from "@moonrake/ui";
import { ShieldAlertIcon, ShieldCheckIcon } from "lucide-react";
import type * as api from "@/lib/api";
import { cn } from "@/lib/utils";
import { pluginUtils } from "./plugin-utils";

export interface PermissionsListArgs {
  declaredCapabilities: readonly api.PluginCapability[];
  addedCapabilities?: readonly api.PluginCapability[];
  isUpdate?: boolean;
}

export function PermissionsList({
  declaredCapabilities,
  addedCapabilities,
  isUpdate = false,
}: PermissionsListArgs) {
  const addedSet = new Set(addedCapabilities ?? []);
  const declaredSet = new Set(declaredCapabilities);
  const extraAdded = (addedCapabilities ?? []).filter(
    (cap) => !declaredSet.has(cap),
  );
  const allCapabilities = [...declaredCapabilities, ...extraAdded];

  if (allCapabilities.length === 0) {
    return (
      <div
        className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground"
        data-testid="permissions-empty"
      >
        <ShieldCheckIcon className="size-4 shrink-0 text-severity-success" />
        <span>No platform capabilities requested.</span>
      </div>
    );
  }

  return (
    <div className="space-y-2" data-testid="permissions-list">
      {isUpdate && addedSet.size > 0 && (
        <div
          className="flex items-start gap-2 rounded-lg border border-severity-warning/35 bg-severity-warning/10 px-3 py-2 text-xs text-severity-warning-text"
          data-testid="permissions-added-banner"
        >
          <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" />
          <span>
            This update requests{" "}
            <span className="font-semibold">
              {addedSet.size}{" "}
              {addedSet.size === 1 ? "new capability" : "new capabilities"}
            </span>{" "}
            beyond what is currently approved.
          </span>
        </div>
      )}

      {isUpdate && addedSet.size === 0 && (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          <ShieldCheckIcon className="size-3.5 shrink-0 text-severity-success" />
          <span>
            No new platform capabilities requested by this update.
          </span>
        </div>
      )}

      <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
        {allCapabilities.map((capability) => {
          const meta = pluginUtils.getCapabilityMeta(capability);
          const isAdded = isUpdate && addedSet.has(capability);
          return (
            <div
              key={capability}
              data-testid={
                isAdded ? "permission-rule-added" : "permission-rule"
              }
              className={cn(
                "flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs",
                isAdded && "bg-severity-warning/8",
              )}
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <StatusBadge
                    tone={meta.mutating ? "warning" : "info"}
                    size="sm"
                  >
                    <span className="font-mono">{meta.capability}</span>
                  </StatusBadge>
                  <span className="font-medium text-foreground">
                    {meta.label}
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {meta.description}
                </p>
              </div>
              {isAdded && (
                <StatusBadge tone="warning" size="sm">
                  New capability requested
                </StatusBadge>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
