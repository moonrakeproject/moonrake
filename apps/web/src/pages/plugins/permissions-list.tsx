import { StatusBadge } from "@moonrake/ui";
import { ShieldAlertIcon, ShieldCheckIcon } from "lucide-react";
import type * as api from "@/lib/api";
import { cn } from "@/lib/utils";
import { pluginUtils } from "./plugin-utils";

export interface PermissionsListArgs {
  declaredPermissions: readonly api.PluginPolicyRule[];
  addedPermissions?: readonly api.PluginPolicyRule[];
  isUpdate?: boolean;
}

const MUTATING_VERBS = new Set([
  "create",
  "update",
  "patch",
  "delete",
  "deletecollection",
  "*",
]);

export function PermissionsList({
  declaredPermissions,
  addedPermissions,
  isUpdate = false,
}: PermissionsListArgs) {
  const addedKeys = new Set(
    (addedPermissions ?? []).map((rule) => pluginUtils.policyRuleKey(rule)),
  );

  // Merge declared permissions with any added rules not already represented.
  const declaredKeys = new Set(
    declaredPermissions.map((rule) => pluginUtils.policyRuleKey(rule)),
  );
  const extraAdded = (addedPermissions ?? []).filter(
    (rule) => !declaredKeys.has(pluginUtils.policyRuleKey(rule)),
  );
  const allRules = [...declaredPermissions, ...extraAdded];

  if (allRules.length === 0) {
    return (
      <div
        className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground"
        data-testid="permissions-empty"
      >
        <ShieldCheckIcon className="size-4 shrink-0 text-severity-success" />
        <span>No Kubernetes API permissions requested.</span>
      </div>
    );
  }

  return (
    <div className="space-y-2" data-testid="permissions-list">
      {isUpdate && addedKeys.size > 0 && (
        <div
          className="flex items-start gap-2 rounded-lg border border-severity-warning/35 bg-severity-warning/10 px-3 py-2 text-xs text-severity-warning-text"
          data-testid="permissions-added-banner"
        >
          <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" />
          <span>
            This update requests{" "}
            <span className="font-semibold">
              {addedKeys.size}{" "}
              {addedKeys.size === 1 ? "new permission" : "new permissions"}
            </span>{" "}
            beyond what is currently approved.
          </span>
        </div>
      )}

      {isUpdate && addedKeys.size === 0 && (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          <ShieldCheckIcon className="size-3.5 shrink-0 text-severity-success" />
          <span>
            No new Kubernetes API permissions requested by this update.
          </span>
        </div>
      )}

      <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
        {allRules.map((rule, idx) => {
          const key = pluginUtils.policyRuleKey(rule);
          const isAdded = isUpdate && addedKeys.has(key);
          return (
            <div
              key={`${key}:${idx}`}
              data-testid={
                isAdded ? "permission-rule-added" : "permission-rule"
              }
              className={cn(
                "space-y-1.5 px-3 py-2.5 text-xs",
                isAdded && "bg-severity-warning/8",
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-muted-foreground">
                    API group:
                  </span>
                  <span className="font-mono font-medium text-foreground">
                    {pluginUtils.formatApiGroups(rule.apiGroups)}
                  </span>
                </div>
                {isAdded && (
                  <StatusBadge tone="warning" size="sm">
                    New permission requested
                  </StatusBadge>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-muted-foreground">
                  Resources:
                </span>
                {rule.resources.map((resource) => (
                  <span
                    key={resource}
                    className="rounded border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                  >
                    {resource}
                  </span>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-muted-foreground">
                  Verbs:
                </span>
                {rule.verbs.map((verb) => (
                  <span
                    key={verb}
                    className={cn(
                      "rounded border px-1.5 py-0.5 font-mono text-[11px]",
                      MUTATING_VERBS.has(verb)
                        ? "border-severity-warning/30 bg-severity-warning/10 text-severity-warning-text"
                        : "border-border bg-muted/40 text-muted-foreground",
                    )}
                  >
                    {verb}
                  </span>
                ))}
              </div>

              {rule.resourceNames && rule.resourceNames.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-muted-foreground">
                    Names:
                  </span>
                  {rule.resourceNames.map((resName) => (
                    <span
                      key={resName}
                      className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                    >
                      {resName}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
