import {
  Button,
  EmptyState,
  ErrorState,
  Input,
  MonoChip,
  PageHeader,
  Skeleton,
  Tooltip,
  TooltipTrigger,
} from "@moonrake/ui";
import {
  ArrowsClockwise,
  MagnifyingGlass,
  Plus,
  PuzzlePiece,
  SlidersHorizontal,
  Trash,
  X,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import * as api from "@/lib/api";
import { useGlobalCan } from "@/lib/auth";
import { cn } from "@/lib/utils";
import { InstallPluginDialog } from "./install-plugin-dialog";
import {
  PluginIconTile,
  PluginScopeLabel,
  PluginStatusPill,
  pluginDisplay,
} from "./plugin-display";
import { RemovePluginDialog } from "./remove-plugin-dialog";
import { ScopePluginDialog } from "./scope-plugin-dialog";

function matchesFilter(plugin: api.Plugin, query: string): boolean {
  if (plugin.name.toLowerCase().includes(query)) return true;
  if (pluginDisplay.resolveTitle(plugin).toLowerCase().includes(query)) {
    return true;
  }
  if (pluginDisplay.resolveDescription(plugin).toLowerCase().includes(query)) {
    return true;
  }
  if (plugin.ref.toLowerCase().includes(query)) return true;
  if (plugin.status.phase.toLowerCase().includes(query)) return true;
  if (
    plugin.scope.type === "Cluster" &&
    "all projects cluster".includes(query)
  ) {
    return true;
  }
  if (
    (plugin.scope.projects ?? []).some((project) =>
      project.toLowerCase().includes(query),
    )
  ) {
    return true;
  }
  if (
    (plugin.status.componentTypes ?? []).some(
      (ct) =>
        ct.id.toLowerCase().includes(query) ||
        ct.displayName.toLowerCase().includes(query) ||
        (ct.description ?? "").toLowerCase().includes(query),
    )
  ) {
    return true;
  }
  return false;
}

function PluginsLoadingSkeleton() {
  return (
    <div
      className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card"
      aria-busy="true"
      aria-label="Loading plugins"
    >
      {Array.from({ length: 4 }).map((_, idx) => (
        <div
          key={idx}
          className="flex items-center justify-between gap-6 px-4 py-3.5"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <Skeleton className="size-8 shrink-0 rounded-md" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-3.5 w-32 rounded-sm" />
              <Skeleton className="h-3 w-64 max-w-full rounded-sm" />
            </div>
          </div>
          <Skeleton className="h-5 w-20 shrink-0 rounded-full" />
        </div>
      ))}
    </div>
  );
}

export default function Plugins() {
  const canGlobal = useGlobalCan();
  const canList = canGlobal("plugins.list");
  const canManage = canGlobal("plugins.manage");

  const pluginsQuery = useQuery({
    ...api.plugins.list(),
    enabled: canList,
  });

  const [filterQuery, setFilterQuery] = useState("");
  const [installOpen, setInstallOpen] = useState(false);
  const [updatingPlugin, setUpdatingPlugin] = useState<api.Plugin | null>(null);
  const [scopingPlugin, setScopingPlugin] = useState<api.Plugin | null>(null);
  const [removingPlugin, setRemovingPlugin] = useState<api.Plugin | null>(null);

  const plugins = useMemo(() => pluginsQuery.data ?? [], [pluginsQuery.data]);
  const showSearch = plugins.length > 5;

  const filteredPlugins = useMemo(() => {
    const sorted = [...plugins].sort((a, b) => a.name.localeCompare(b.name));
    if (!showSearch) return sorted;
    const normalized = filterQuery.trim().toLowerCase();
    if (!normalized) return sorted;
    return sorted.filter((plugin) => matchesFilter(plugin, normalized));
  }, [plugins, showSearch, filterQuery]);

  if (!canList) {
    return (
      <ErrorState
        tone="neutral"
        title="Access denied"
        message="You need permission to view installed plugins."
      />
    );
  }

  return (
    <div className="space-y-6" data-testid="plugins-page">
      <PageHeader
        title="Plugins"
        badge={
          !pluginsQuery.isLoading && !pluginsQuery.isError ? (
            <MonoChip tone="muted">{plugins.length}</MonoChip>
          ) : undefined
        }
        description="Manage installed cluster plugins, versions, and project visibility."
        actions={
          canManage ? (
            <Button
              size="sm"
              onPress={() => setInstallOpen(true)}
              data-testid="plugin-install-button"
            >
              <Plus weight="regular" className="size-3.5" />
              Install plugin
            </Button>
          ) : undefined
        }
      />

      {pluginsQuery.isLoading ? (
        <PluginsLoadingSkeleton />
      ) : pluginsQuery.isError ? (
        <ErrorState
          title="Unable to load plugins"
          error={pluginsQuery.error}
          onRetry={() => {
            void pluginsQuery.refetch();
          }}
        />
      ) : plugins.length === 0 ? (
        <EmptyState
          framed
          icon={<PuzzlePiece weight="regular" />}
          title="No plugins installed"
          description="Install a plugin from a pinned OCI reference to add component types, panels, and actions."
          action={
            canManage ? (
              <Button
                size="sm"
                onPress={() => setInstallOpen(true)}
                data-testid="plugin-empty-install-button"
              >
                <Plus weight="regular" className="size-3.5" />
                Install plugin
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="space-y-4">
          {showSearch && (
            <div className="relative max-w-xs">
              <MagnifyingGlass
                weight="regular"
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                inputSize="sm"
                type="search"
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                placeholder="Filter plugins..."
                aria-label="Filter plugins"
                className="pl-8 pr-7"
              />
              {filterQuery && (
                <button
                  type="button"
                  onClick={() => setFilterQuery("")}
                  aria-label="Clear filter"
                  className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground"
                >
                  <X weight="regular" className="size-3" />
                </button>
              )}
            </div>
          )}

          {filteredPlugins.length === 0 ? (
            <div className="rounded-lg border border-border bg-card px-4 py-10 text-center">
              <p className="text-[13px] font-medium text-foreground">
                No plugins match &ldquo;{filterQuery.trim()}&rdquo;
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Try a different plugin name, component, or project scope.
              </p>
              <Button
                size="xs"
                variant="outline"
                className="mt-3"
                onPress={() => setFilterQuery("")}
              >
                Clear filter
              </Button>
            </div>
          ) : (
            <div className="overflow-hidden rounded-lg border border-border bg-card">
              <div
                className={cn(
                  "hidden items-center gap-4 border-b border-border bg-muted/35 px-4 py-2.5 text-xs font-medium text-muted-foreground md:grid",
                  canManage
                    ? "md:grid-cols-[minmax(0,1fr)_140px_110px_104px_96px]"
                    : "md:grid-cols-[minmax(0,1fr)_140px_110px_104px]",
                )}
              >
                <span>Plugin</span>
                <span>Scope</span>
                <span>Version</span>
                <span>Status</span>
                {canManage && <span className="text-right">Actions</span>}
              </div>

              <div className="divide-y divide-border">
                {filteredPlugins.map((plugin) => {
                  const title = pluginDisplay.resolveTitle(plugin);
                  const description = pluginDisplay.resolveDescription(plugin);
                  const version = pluginDisplay.formatVersion(
                    plugin.status.version,
                  );
                  const componentTypes = plugin.status.componentTypes ?? [];
                  const maxVisibleComponents = 8;
                  const visibleComponents = componentTypes.slice(
                    0,
                    maxVisibleComponents,
                  );
                  const overflowCount =
                    componentTypes.length - visibleComponents.length;

                  return (
                    <div
                      key={plugin.name}
                      data-testid={`plugin-row-${plugin.name}`}
                      className={cn(
                        "group relative grid grid-cols-1 items-center gap-3 px-4 py-3.5 transition-colors hover:bg-muted/25 md:gap-4",
                        canManage
                          ? "md:grid-cols-[minmax(0,1fr)_140px_110px_104px_96px]"
                          : "md:grid-cols-[minmax(0,1fr)_140px_110px_104px]",
                      )}
                    >
                      <div className="flex min-w-0 items-start gap-3">
                        <div className="mt-0.5 shrink-0">
                          <PluginIconTile name={plugin.name} size="sm" />
                        </div>
                        <div className="min-w-0">
                          <Link
                            to={`/plugins/${encodeURIComponent(plugin.name)}`}
                            className="block max-w-full truncate text-[13.5px] font-medium text-foreground outline-none after:absolute after:inset-0 focus-visible:underline"
                          >
                            {title}
                          </Link>
                          <p className="truncate text-xs text-muted-foreground">
                            {description}
                          </p>
                          {visibleComponents.length > 0 && (
                            <div className="mt-2 flex flex-wrap items-center gap-1">
                              {visibleComponents.map((ct) => (
                                <span
                                  key={ct.id}
                                  className="inline-flex items-center rounded border border-border/80 bg-muted/40 px-1.5 py-0.5 text-[11px] leading-none font-medium text-muted-foreground"
                                >
                                  {ct.displayName || ct.id}
                                </span>
                              ))}
                              {overflowCount > 0 && (
                                <span className="inline-flex items-center rounded border border-border/80 bg-muted/40 px-1.5 py-0.5 font-mono text-[10.5px] leading-none text-muted-foreground">
                                  +{overflowCount}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="min-w-0">
                        <PluginScopeLabel plugin={plugin} />
                      </div>

                      <div className="font-mono text-xs text-muted-foreground tabular-nums">
                        {version ?? "—"}
                      </div>

                      <div>
                        <PluginStatusPill plugin={plugin} />
                      </div>

                      {canManage && (
                        <div className="relative z-10 flex items-center gap-0.5 md:justify-end">
                          <TooltipTrigger delay={200}>
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label={`Update ${title}`}
                              onPress={() => setUpdatingPlugin(plugin)}
                              data-testid={`plugin-update-${plugin.name}`}
                              className="text-muted-foreground hover:text-foreground"
                            >
                              <ArrowsClockwise
                                weight="regular"
                                className="size-3.5"
                              />
                            </Button>
                            <Tooltip placement="top">Update version</Tooltip>
                          </TooltipTrigger>

                          <TooltipTrigger delay={200}>
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label={`Change scope for ${title}`}
                              onPress={() => setScopingPlugin(plugin)}
                              data-testid={`plugin-scope-${plugin.name}`}
                              className="text-muted-foreground hover:text-foreground"
                            >
                              <SlidersHorizontal
                                weight="regular"
                                className="size-3.5"
                              />
                            </Button>
                            <Tooltip placement="top">Change scope</Tooltip>
                          </TooltipTrigger>

                          <TooltipTrigger delay={200}>
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label={`Remove ${title}`}
                              onPress={() => setRemovingPlugin(plugin)}
                              data-testid={`plugin-remove-${plugin.name}`}
                              className="text-muted-foreground hover:text-destructive"
                            >
                              <Trash weight="regular" className="size-3.5" />
                            </Button>
                            <Tooltip placement="top">Remove plugin</Tooltip>
                          </TooltipTrigger>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      <InstallPluginDialog
        open={installOpen}
        onOpenChange={setInstallOpen}
      />

      <InstallPluginDialog
        open={updatingPlugin !== null}
        onOpenChange={(open) => {
          if (!open) setUpdatingPlugin(null);
        }}
        existingPlugin={updatingPlugin}
      />

      <ScopePluginDialog
        plugin={scopingPlugin}
        open={scopingPlugin !== null}
        onOpenChange={(open) => {
          if (!open) setScopingPlugin(null);
        }}
      />

      <RemovePluginDialog
        plugin={removingPlugin}
        open={removingPlugin !== null}
        onOpenChange={(open) => {
          if (!open) setRemovingPlugin(null);
        }}
      />
    </div>
  );
}
