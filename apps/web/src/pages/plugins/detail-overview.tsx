import {
  Button,
  MonoChip,
  PageSection,
  PropertyList,
  PropertyRow,
  StatusBadge,
} from "@moonrake/ui";
import {
  ArrowRight,
  FolderSimple,
  Globe,
  ShieldCheck,
  ShieldWarning,
} from "@phosphor-icons/react";
import { Link } from "react-router";
import type * as api from "@/lib/api";
import {
  type ExtensionCatalog,
  type PermissionSummary,
  pluginDetail,
} from "@/lib/plugins/detail";
import { cn } from "@/lib/utils";
import { PluginIconTile } from "./plugin-display";
import { pluginUtils } from "./plugin-utils";

export type PluginDetailTab = "overview" | "components" | "usage" | "settings";

export interface PluginOverviewTabArgs {
  plugin: api.Plugin;
  catalog: ExtensionCatalog;
  permissions: PermissionSummary;
  canManage: boolean;
  onSelectTab: (tab: PluginDetailTab) => void;
  onEditScope: () => void;
  onReviewUpdate: () => void;
}

function formatConditionLabel(type: string): string {
  switch (type) {
    case "APICompatible":
      return "API compatible";
    case "PermissionsApproved":
      return "Permissions approved";
    case "Ready":
      return "Ready";
    default:
      return type.replace(/([a-z])([A-Z])/g, "$1 $2");
  }
}

export function PluginOverviewTab({
  plugin,
  catalog,
  permissions,
  canManage,
  onSelectTab,
  onEditScope,
  onReviewUpdate,
}: PluginOverviewTabArgs) {
  const isDev = Boolean(plugin.dev);
  const types = plugin.status.componentTypes ?? [];
  const conditions = plugin.status.conditions ?? [];
  const scopeProjects = plugin.scope.projects ?? [];
  const createdRelative = pluginDetail.formatRelativeTime({
    iso: plugin.createdAt,
  });
  const shortDigest = pluginUtils.formatShortDigest(
    plugin.status.resolvedDigest,
  );
  const hasPendingPermissions = permissions.totalPendingCount > 0;
  const hasUnhealthyCondition =
    conditions.some((c) => c.status === "False") ||
    (plugin.enabled && plugin.status.phase !== "Ready");
  const totalActions = plugin.status.actions?.length ?? 0;
  const totalPanels = plugin.status.panels?.length ?? 0;

  const healthSection =
    conditions.length > 0 ? (
      <PageSection
        bordered={!hasUnhealthyCondition}
        title="Health"
        description="Runtime reconciliation checks."
        data-testid="plugin-conditions-card"
      >
        <div className="divide-y divide-border border-t border-border">
          {conditions.map((cond) => {
            const tone = pluginDetail.getConditionTone(cond);
            const isFailure = cond.status === "False";
            const relTime = pluginDetail.formatRelativeTime({
              iso: cond.lastTransitionTime,
            });
            return (
              <div
                key={cond.type}
                className="flex flex-col gap-1 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge
                      variant={isFailure ? "pill" : "plain"}
                      tone={tone}
                      size="sm"
                      dot
                    >
                      {formatConditionLabel(cond.type)}
                    </StatusBadge>
                    {isFailure && cond.reason && (
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {cond.reason}
                      </span>
                    )}
                  </div>
                  {cond.message && (
                    <p className="pl-3 text-xs leading-relaxed text-muted-foreground">
                      {cond.message}
                    </p>
                  )}
                </div>
                {relTime && (
                  <span
                    className="shrink-0 font-mono text-[11px] text-muted-foreground/80 tabular-nums"
                    title={cond.lastTransitionTime}
                  >
                    {relTime}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </PageSection>
    ) : null;

  const providesSummary = [
    types.length > 0
      ? `${types.length} ${types.length === 1 ? "component" : "components"}`
      : null,
    catalog.totalProviders > 0
      ? `${catalog.totalProviders} ${catalog.totalProviders === 1 ? "provider" : "providers"}`
      : null,
    totalPanels > 0
      ? `${totalPanels} ${totalPanels === 1 ? "panel" : "panels"}`
      : null,
    totalActions > 0
      ? `${totalActions} ${totalActions === 1 ? "action" : "actions"}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const showHealthFirst = hasUnhealthyCondition && healthSection !== null;

  return (
    <div className="space-y-8" data-testid="plugin-tab-overview">
      {showHealthFirst && healthSection}

      {/* What this plugin provides */}
      {types.length > 0 && (
        <PageSection
          bordered={showHealthFirst}
          title="Provides"
          description={providesSummary}
          action={
            <Button
              size="xs"
              variant="outline"
              onPress={() => onSelectTab("components")}
            >
              Inspect components
              <ArrowRight weight="regular" className="size-3" />
            </Button>
          }
        >
          <div className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
            {types.map((ct) => {
              const unavailable = (ct.providers ?? []).filter(
                (p) => !p.available,
              ).length;
              return (
                <button
                  key={ct.id}
                  type="button"
                  onClick={() => onSelectTab("components")}
                  className="group flex min-w-0 cursor-pointer items-start gap-2 rounded-md px-2 py-2 text-left transition-colors hover:bg-muted/40"
                >
                  <div className="mt-0.5 shrink-0">
                    <PluginIconTile name={ct.id} size="sm" />
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[13px] font-medium text-foreground group-hover:text-primary">
                        {ct.displayName || ct.id}
                      </span>
                      {unavailable > 0 && (
                        <StatusBadge tone="warning" size="sm" dot>
                          {unavailable} unavailable
                        </StatusBadge>
                      )}
                    </div>
                    {ct.description && (
                      <p className="truncate text-xs text-muted-foreground">
                        {ct.description}
                      </p>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </PageSection>
      )}

      {/* Scope */}
      <PageSection
        bordered={showHealthFirst || types.length > 0}
        title="Scope"
        description="Projects that can use this plugin."
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            {plugin.scope.type === "Cluster" ? (
              <div className="flex items-center gap-2 text-[13px] text-foreground">
                <Globe
                  weight="regular"
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <span className="font-medium">All projects</span>
              </div>
            ) : scopeProjects.length === 0 ? (
              <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
                <FolderSimple weight="regular" className="size-4 shrink-0" />
                <span>No projects assigned</span>
              </div>
            ) : (
              <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                {scopeProjects.map((project) => (
                  <Link
                    key={project}
                    to={`/projects/${encodeURIComponent(project)}`}
                    className="inline-flex items-center gap-1.5 font-mono text-[13px] text-foreground underline-offset-4 transition-colors hover:text-primary hover:underline"
                  >
                    <FolderSimple
                      weight="regular"
                      className="size-3.5 text-muted-foreground"
                    />
                    {project}
                  </Link>
                ))}
              </div>
            )}
          </div>

          {canManage && !isDev && (
            <Button
              size="xs"
              variant="outline"
              className="shrink-0 self-start sm:self-center"
              onPress={onEditScope}
            >
              Change scope
            </Button>
          )}
        </div>
      </PageSection>

      {/* Permissions */}
      <PageSection
        title="Permissions"
        badge={
          hasPendingPermissions ? (
            <StatusBadge tone="warning" size="sm">
              {permissions.totalPendingCount} pending
            </StatusBadge>
          ) : undefined
        }
        description="Approved platform and runtime access."
        action={
          hasPendingPermissions && canManage && !isDev ? (
            <Button size="xs" variant="outline" onPress={onReviewUpdate}>
              Review &amp; approve
            </Button>
          ) : undefined
        }
        data-testid="plugin-permissions-card"
      >
        {permissions.capabilities.length === 0 &&
        permissions.runtimePermissions.length === 0 ? (
          <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <ShieldCheck
              weight="regular"
              className="size-4 shrink-0 text-severity-success"
            />
            <span>No elevated permissions required.</span>
          </div>
        ) : (
          <div className="space-y-4">
            {permissions.capabilities.length > 0 && (
              <div className="divide-y divide-border border-t border-border">
                {permissions.capabilities.map(({ capability, approved }) => {
                  const meta = pluginUtils.getCapabilityMeta(capability);
                  return (
                    <div
                      key={capability}
                      className={cn(
                        "flex min-h-11 items-center justify-between gap-4 py-2",
                        !approved &&
                          "-mx-2 rounded-md bg-severity-warning/10 px-2",
                      )}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        {!approved && (
                          <ShieldWarning
                            weight="regular"
                            className="size-3.5 shrink-0 text-severity-warning-text"
                          />
                        )}
                        <span className="text-[13px] font-medium text-foreground">
                          {meta.label}
                        </span>
                        {!approved && (
                          <StatusBadge tone="warning" size="sm">
                            Pending
                          </StatusBadge>
                        )}
                      </div>
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">
                        {meta.capability}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            {permissions.runtimePermissions.length > 0 && (
              <div className="space-y-2">
                <div className="text-xs font-medium text-muted-foreground">
                  Runtime resources
                </div>
                <div className="space-y-3">
                  {permissions.runtimePermissions.map(
                    ({ runtime, permissions: perms }) => (
                      <div key={runtime} className="space-y-1.5">
                        <div className="text-[13px] font-medium capitalize text-foreground">
                          {runtime}
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                          {perms.map(({ permission, approved }) =>
                            approved ? (
                              <span
                                key={permission}
                                className="font-mono text-xs text-muted-foreground"
                              >
                                {permission}
                              </span>
                            ) : (
                              <MonoChip key={permission} tone="warning">
                                {permission} (pending)
                              </MonoChip>
                            ),
                          )}
                        </div>
                      </div>
                    ),
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </PageSection>

      {/* Artifact */}
      <PageSection
        title={isDev ? "Dev tunnel" : "Artifact"}
        description={
          isDev
            ? "Connected local development session."
            : "Pinned OCI reference and runtime version."
        }
      >
        <PropertyList className="border-t border-border text-[13px]">
          <PropertyRow
            label={isDev ? "Endpoint" : "Reference"}
            mono
            valueTitle={plugin.ref}
            copyValue={plugin.ref}
            copyTitle="Copy reference"
          >
            {plugin.ref}
          </PropertyRow>

          {plugin.status.resolvedDigest && (
            <PropertyRow
              label="Digest"
              mono
              muted
              valueTitle={plugin.status.resolvedDigest}
              copyValue={plugin.status.resolvedDigest}
              copyTitle="Copy digest"
            >
              {shortDigest ?? plugin.status.resolvedDigest}
            </PropertyRow>
          )}

          {!isDev && plugin.pullSecretRef?.name && (
            <PropertyRow label="Pull secret" mono>
              {plugin.pullSecretRef.name}
            </PropertyRow>
          )}

          {plugin.status.pluginApiVersion && (
            <PropertyRow label="API version" mono muted>
              {plugin.status.pluginApiVersion}
            </PropertyRow>
          )}

          {createdRelative && (
            <PropertyRow
              label={isDev ? "Connected" : "Installed"}
              muted
              valueTitle={plugin.createdAt}
            >
              {createdRelative}
            </PropertyRow>
          )}
        </PropertyList>
      </PageSection>

      {/* Health / Conditions */}
      {!showHealthFirst && healthSection}
    </div>
  );
}
