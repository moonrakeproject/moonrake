import {
  ActionButton,
  Button,
  ErrorState,
  PageHeader,
  Skeleton,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@moonrake/ui";
import {
  ArrowsClockwise,
  CaretRight,
  PlayCircle,
  ShieldWarning,
} from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { useGlobalCan } from "@/lib/auth";
import { pluginDetail } from "@/lib/plugins/detail";
import { PluginComponentsTab } from "./detail-components";
import { type PluginDetailTab, PluginOverviewTab } from "./detail-overview";
import { PluginSettingsTab } from "./detail-settings";
import { PluginUsageTab } from "./detail-usage";
import { InstallPluginDialog } from "./install-plugin-dialog";
import {
  PluginIconTile,
  PluginStatusPill,
  pluginDisplay,
} from "./plugin-display";
import { RemovePluginDialog } from "./remove-plugin-dialog";
import { ScopePluginDialog } from "./scope-plugin-dialog";

const TAB_TRIGGER_CLASSES =
  "-mb-px h-full flex-none px-0.5 text-[13.5px] font-medium group-data-horizontal/tabs:after:h-[2px]";

function parseDetailTab(
  raw: string | null,
  canShowSettings: boolean,
): PluginDetailTab {
  switch (raw) {
    case "components":
    case "usage":
      return raw;
    case "settings":
      return canShowSettings ? "settings" : "overview";
    default:
      return "overview";
  }
}

function PluginDetailSkeleton() {
  return (
    <div
      role="status"
      className="space-y-6"
      aria-busy="true"
      aria-label="Loading plugin"
    >
      <Skeleton className="h-4 w-32 rounded-sm" />
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-center gap-4">
          <Skeleton className="size-11 rounded-lg" />
          <div className="space-y-2">
            <Skeleton className="h-6 w-44 rounded-sm" />
            <Skeleton className="h-4 w-72 rounded-sm" />
          </div>
        </div>
        <Skeleton className="h-8 w-24 rounded-md" />
      </div>
      <div className="flex gap-6 border-b border-border pb-2">
        <Skeleton className="h-4 w-16 rounded-sm" />
        <Skeleton className="h-4 w-24 rounded-sm" />
        <Skeleton className="h-4 w-14 rounded-sm" />
        <Skeleton className="h-4 w-16 rounded-sm" />
      </div>
      <div className="space-y-8">
        {["sk-1", "sk-2", "sk-3"].map((key) => (
          <div
            key={key}
            className="grid grid-cols-1 gap-6 lg:grid-cols-[240px_minmax(0,1fr)] lg:gap-12"
          >
            <div className="space-y-2">
              <Skeleton className="h-4 w-24 rounded-sm" />
              <Skeleton className="h-3.5 w-44 rounded-sm" />
            </div>
            <Skeleton className="h-24 w-full rounded-lg" />
          </div>
        ))}
      </div>
    </div>
  );
}

export default function PluginDetail() {
  const { name } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const canGlobal = useGlobalCan();
  const canList = canGlobal("plugins.list");
  const canManage = canGlobal("plugins.manage");

  const pluginQuery = useQuery({
    ...api.plugins.get(name ?? ""),
    enabled: canList && Boolean(name),
  });

  const plugin = pluginQuery.data;
  const isDev = Boolean(plugin?.dev);

  const dependentsQuery = useQuery({
    ...api.plugins.dependents(name ?? ""),
    enabled: canList && Boolean(name) && Boolean(plugin) && !isDev,
  });

  const enableMutation = useMutation(api.plugins.update);

  const [updateOpen, setUpdateOpen] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);

  const catalog = useMemo(
    () => (plugin ? pluginDetail.buildExtensionCatalog(plugin) : null),
    [plugin],
  );
  const permissions = useMemo(
    () => (plugin ? pluginDetail.computePermissionSummary(plugin) : null),
    [plugin],
  );

  if (!canList) {
    return (
      <ErrorState
        tone="neutral"
        title="Access denied"
        message="You need permission to view installed plugins."
      />
    );
  }

  if (pluginQuery.isLoading) {
    return <PluginDetailSkeleton />;
  }

  if (pluginQuery.isError || !plugin || !catalog || !permissions) {
    return (
      <div className="space-y-4">
        <nav aria-label="Breadcrumb">
          <Link
            to="/plugins"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            Plugins
          </Link>
        </nav>
        <ErrorState
          title="Unable to load plugin"
          error={pluginQuery.error}
          onRetry={() => {
            void pluginQuery.refetch();
          }}
        />
      </div>
    );
  }

  const title = pluginDisplay.resolveTitle(plugin);
  const description = pluginDisplay.resolveDescription(plugin);
  const version = pluginDisplay.formatVersion(plugin.status.version);
  const isPendingApproval = plugin.status.phase === "PendingApproval";
  const canShowSettings = canManage && !isDev;
  const activeTab = parseDetailTab(searchParams.get("tab"), canShowSettings);
  const componentCount = plugin.status.componentTypes?.length ?? 0;

  const selectTab = (tab: PluginDetailTab) => {
    const next = new URLSearchParams(searchParams);
    if (tab === "overview") {
      next.delete("tab");
    } else {
      next.set("tab", tab);
    }
    setSearchParams(next, { replace: true });
  };

  const handleEnable = async () => {
    await enableMutation.mutateAsync({ name: plugin.name, enabled: true });
    toast.success(`Enabled plugin ${plugin.name}`);
  };

  return (
    <div data-testid="plugin-detail-page">
      <Tabs
        selectedKey={activeTab}
        className="gap-0"
        onSelectionChange={(key) => {
          selectTab(parseDetailTab(String(key), canShowSettings));
        }}
      >
        <PageHeader
          breadcrumb={
            <nav
              aria-label="Breadcrumb"
              className="flex items-center gap-1.5 text-xs text-muted-foreground"
            >
              <Link
                to="/plugins"
                className="transition-colors hover:text-foreground"
              >
                Plugins
              </Link>
              <CaretRight weight="regular" className="size-3 opacity-60" />
              <span className="font-medium text-foreground">{title}</span>
            </nav>
          }
          leading={<PluginIconTile name={plugin.name} size="lg" />}
          title={title}
          badge={
            <div className="flex flex-wrap items-center gap-2">
              <PluginStatusPill plugin={plugin} size="sm" />
              {isDev && (
                <StatusBadge
                  tone="info"
                  size="sm"
                  data-testid="plugin-dev-badge"
                >
                  Dev tunnel
                </StatusBadge>
              )}
              {version && (
                <span className="font-mono text-xs text-muted-foreground tabular-nums">
                  {version}
                </span>
              )}
            </div>
          }
          description={description}
          actions={
            canManage && !isDev ? (
              <>
                {!plugin.enabled && (
                  <ActionButton
                    size="sm"
                    icon={<PlayCircle weight="regular" className="size-3.5" />}
                    isLoading={enableMutation.isPending}
                    loadingLabel="Enabling..."
                    onAction={handleEnable}
                    onError={(err) =>
                      toast.error(
                        err instanceof Error
                          ? err.message
                          : "Failed to enable plugin",
                      )
                    }
                  >
                    Enable
                  </ActionButton>
                )}
                <Button
                  size="sm"
                  variant={
                    isPendingApproval && plugin.enabled ? "default" : "outline"
                  }
                  onPress={() => setUpdateOpen(true)}
                  data-testid={`plugin-update-${plugin.name}`}
                >
                  {isPendingApproval ? (
                    <ShieldWarning weight="regular" className="size-3.5" />
                  ) : (
                    <ArrowsClockwise weight="regular" className="size-3.5" />
                  )}
                  {isPendingApproval ? "Review & approve" : "Update"}
                </Button>
              </>
            ) : undefined
          }
          tabs={
            <TabsList
              variant="line"
              className="gap-6 p-0 group-data-horizontal/tabs:h-10"
            >
              <TabsTrigger
                id="overview"
                className={TAB_TRIGGER_CLASSES}
                data-testid="plugin-tab-trigger-overview"
              >
                Overview
              </TabsTrigger>
              <TabsTrigger
                id="components"
                className={TAB_TRIGGER_CLASSES}
                data-testid="plugin-tab-trigger-components"
              >
                <span className="inline-flex items-baseline gap-1.5">
                  <span>Components</span>
                  {componentCount > 0 && (
                    <span className="font-mono text-[11px] leading-none text-muted-foreground/80 tabular-nums">
                      {componentCount}
                    </span>
                  )}
                </span>
              </TabsTrigger>
              <TabsTrigger
                id="usage"
                className={TAB_TRIGGER_CLASSES}
                data-testid="plugin-tab-trigger-usage"
              >
                <span className="inline-flex items-baseline gap-1.5">
                  <span>Usage</span>
                  {!isDev && dependentsQuery.data !== undefined && (
                    <span className="font-mono text-[11px] leading-none text-muted-foreground/80 tabular-nums">
                      {dependentsQuery.data.totalComponents}
                    </span>
                  )}
                </span>
              </TabsTrigger>
              {canShowSettings && (
                <TabsTrigger
                  id="settings"
                  className={TAB_TRIGGER_CLASSES}
                  data-testid="plugin-tab-trigger-settings"
                >
                  Settings
                </TabsTrigger>
              )}
            </TabsList>
          }
        />

        <div className="min-w-0 pt-6">
          <TabsContent id="overview">
            <PluginOverviewTab
              plugin={plugin}
              catalog={catalog}
              permissions={permissions}
              canManage={canManage}
              onSelectTab={selectTab}
              onEditScope={() => setScopeOpen(true)}
              onReviewUpdate={() => setUpdateOpen(true)}
            />
          </TabsContent>

          <TabsContent id="components">
            <PluginComponentsTab plugin={plugin} catalog={catalog} />
          </TabsContent>

          <TabsContent id="usage">
            <PluginUsageTab
              plugin={plugin}
              dependents={dependentsQuery.data}
              isLoading={dependentsQuery.isLoading}
              isError={dependentsQuery.isError}
              error={dependentsQuery.error}
              onRetry={() => {
                void dependentsQuery.refetch();
              }}
            />
          </TabsContent>

          {canShowSettings && (
            <TabsContent id="settings">
              <PluginSettingsTab
                plugin={plugin}
                dependentsCount={dependentsQuery.data?.totalComponents}
                onUpdateVersion={() => setUpdateOpen(true)}
                onEditScope={() => setScopeOpen(true)}
                onRemove={() => setRemoveOpen(true)}
              />
            </TabsContent>
          )}
        </div>
      </Tabs>

      <InstallPluginDialog
        open={updateOpen}
        onOpenChange={setUpdateOpen}
        existingPlugin={plugin}
      />

      <ScopePluginDialog
        plugin={plugin}
        open={scopeOpen}
        onOpenChange={setScopeOpen}
      />

      <RemovePluginDialog
        plugin={plugin}
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        onRemoved={() => {
          void navigate("/plugins");
        }}
      />
    </div>
  );
}
