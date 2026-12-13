import {
  Button,
  CopyButton,
  DisclosureItem,
  DisclosureList,
  EmptyState,
  MonoChip,
  SearchInput,
  StatusBadge,
} from "@moonrake/ui";
import { Cube, Layout, LockSimple, WarningCircle } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import type * as api from "@/lib/api";
import { type ExtensionCatalog, pluginDetail } from "@/lib/plugins/detail";
import { PluginIconTile } from "./plugin-display";

export interface PluginComponentsTabArgs {
  plugin: api.Plugin;
  catalog: ExtensionCatalog;
}

function distinctSlug(
  displayName: string | undefined,
  id: string,
): string | undefined {
  const label = displayName?.trim();
  if (!label) return undefined;
  return label.toLowerCase() === id.toLowerCase() ? undefined : id;
}

function ActionList({
  actions,
}: {
  actions: readonly api.PluginActionSummary[];
}) {
  return (
    <div className="divide-y divide-border border-t border-border">
      {actions.map((action) => {
        const slug = distinctSlug(action.displayName, action.id);
        return (
          <div
            key={action.id}
            className="flex flex-col gap-1.5 py-2 text-xs sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">
                  {action.displayName || action.id}
                </span>
                {slug && (
                  <span className="font-mono text-[11px] text-muted-foreground/80">
                    {slug}
                  </span>
                )}
              </div>
              {action.description && (
                <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                  {action.description}
                </p>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <span className="font-mono text-[11px] text-muted-foreground">
                {action.role}
              </span>
              {action.mutating && <MonoChip tone="warning">mutating</MonoChip>}
              {action.streaming && <MonoChip tone="accent">streaming</MonoChip>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function PanelList({ panels }: { panels: readonly api.PluginPanelSummary[] }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border pt-2">
      {panels.map((panel) => {
        const slug = distinctSlug(panel.title, panel.id);
        return (
          <div
            key={panel.id}
            className="inline-flex items-center gap-1.5 text-xs"
          >
            <Layout
              weight="regular"
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            <span className="font-medium text-foreground">
              {panel.title || panel.id}
            </span>
            {slug && (
              <span className="font-mono text-[11px] text-muted-foreground/75">
                {slug}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function PluginComponentsTab({
  plugin,
  catalog,
}: PluginComponentsTabArgs) {
  const types = useMemo(
    () => plugin.status.componentTypes ?? [],
    [plugin.status.componentTypes],
  );
  const { panelsByType, actionsByType, sharedPanels, sharedActions } = catalog;

  const [filterQuery, setFilterQuery] = useState("");
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() =>
    types.length <= 2 ? new Set(types.map((t) => t.id)) : new Set(),
  );
  const [searchCollapsedIds, setSearchCollapsedIds] = useState<Set<string>>(
    () => new Set(),
  );

  const normalizedQuery = filterQuery.trim();
  const isSearching = normalizedQuery.length > 0;

  const filteredTypes = useMemo(
    () =>
      pluginDetail.filterComponentTypes({
        types,
        panelsByType,
        actionsByType,
        query: normalizedQuery,
      }),
    [types, panelsByType, actionsByType, normalizedQuery],
  );

  const handleQueryChange = (next: string) => {
    setFilterQuery(next);
    setSearchCollapsedIds(new Set());
  };

  const toggleItem = (id: string) => {
    if (isSearching) {
      setSearchCollapsedIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) {
          next.delete(id);
        } else {
          next.add(id);
        }
        return next;
      });
      return;
    }
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const allVisibleExpanded =
    filteredTypes.length > 0 &&
    filteredTypes.every((ct) =>
      isSearching ? !searchCollapsedIds.has(ct.id) : expandedIds.has(ct.id),
    );

  const toggleAll = () => {
    if (isSearching) {
      setSearchCollapsedIds(
        allVisibleExpanded
          ? new Set(filteredTypes.map((ct) => ct.id))
          : new Set(),
      );
      return;
    }
    setExpandedIds(
      allVisibleExpanded
        ? new Set()
        : new Set(filteredTypes.map((ct) => ct.id)),
    );
  };

  if (
    types.length === 0 &&
    sharedPanels.length === 0 &&
    sharedActions.length === 0
  ) {
    return (
      <div data-testid="plugin-tab-components">
        <EmptyState
          icon={<Cube weight="regular" />}
          title="No components"
          description="No component types, panels, or actions declared."
        />
      </div>
    );
  }

  const showToolbar = types.length > 2;

  return (
    <div className="space-y-8" data-testid="plugin-tab-components">
      {types.length > 0 && (
        <div className="space-y-3">
          {showToolbar && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              {types.length > 3 ? (
                <SearchInput
                  value={filterQuery}
                  onValueChange={handleQueryChange}
                  placeholder="Filter components..."
                  aria-label="Filter component types"
                />
              ) : (
                <div />
              )}

              {filteredTypes.length > 0 && (
                <Button size="xs" variant="ghost" onPress={toggleAll}>
                  {allVisibleExpanded ? "Collapse all" : "Expand all"}
                </Button>
              )}
            </div>
          )}

          {filteredTypes.length === 0 ? (
            <div className="border-t border-border py-10 text-center">
              <p className="text-[13px] font-medium text-foreground">
                No matches for &ldquo;{normalizedQuery}&rdquo;
              </p>
              <Button
                size="xs"
                variant="outline"
                className="mt-3"
                onPress={() => handleQueryChange("")}
              >
                Clear
              </Button>
            </div>
          ) : (
            <DisclosureList>
              {filteredTypes.map((ct) => {
                const ctPanels = panelsByType.get(ct.id) ?? [];
                const ctActions = actionsByType.get(ct.id) ?? [];
                const providers = ct.providers ?? [];
                const outputs = ct.outputs ?? [];
                const runtimes = ct.supportedRuntimes ?? [];
                const isPortable =
                  runtimes.length === 0 ||
                  runtimes.includes("*") ||
                  Boolean(ct.coreResource);
                const unavailableCount = providers.filter(
                  (p) => !p.available,
                ).length;
                const hasDetails =
                  providers.length > 0 ||
                  outputs.length > 0 ||
                  ctPanels.length > 0 ||
                  ctActions.length > 0;
                const isExpanded =
                  hasDetails &&
                  (isSearching
                    ? !searchCollapsedIds.has(ct.id)
                    : expandedIds.has(ct.id));

                const summaryParts = [
                  providers.length > 0
                    ? `${providers.length} ${providers.length === 1 ? "provider" : "providers"}`
                    : null,
                  outputs.length > 0
                    ? `${outputs.length} ${outputs.length === 1 ? "output" : "outputs"}`
                    : null,
                  ctPanels.length > 0
                    ? `${ctPanels.length} ${ctPanels.length === 1 ? "panel" : "panels"}`
                    : null,
                  ctActions.length > 0
                    ? `${ctActions.length} ${ctActions.length === 1 ? "action" : "actions"}`
                    : null,
                ].filter((part): part is string => part !== null);

                return (
                  <DisclosureItem
                    key={ct.id}
                    data-testid={`plugin-component-type-${ct.id}`}
                    leading={<PluginIconTile name={ct.id} size="sm" />}
                    title={ct.displayName || ct.id}
                    subtitle={distinctSlug(ct.displayName, ct.id)}
                    badge={
                      !isPortable ? (
                        <MonoChip tone="warning">
                          {runtimes.join(", ")} only
                        </MonoChip>
                      ) : undefined
                    }
                    description={ct.description}
                    meta={
                      <>
                        {unavailableCount > 0 && (
                          <StatusBadge tone="warning" size="sm" dot>
                            {unavailableCount} unavailable
                          </StatusBadge>
                        )}
                        {summaryParts.length > 0 && (
                          <span>{summaryParts.join(" · ")}</span>
                        )}
                      </>
                    }
                    expanded={isExpanded}
                    collapsible={hasDetails}
                    onToggle={hasDetails ? () => toggleItem(ct.id) : undefined}
                  >
                    <div className="space-y-6">
                      {providers.length > 0 && (
                        <div className="space-y-2">
                          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                            <span>Providers</span>
                            <span className="font-mono text-[11px] text-muted-foreground/75 tabular-nums">
                              {providers.length}
                            </span>
                          </div>
                          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                            {providers.map((provider) => {
                              const slug = distinctSlug(
                                provider.displayName,
                                provider.id,
                              );
                              return (
                                <div
                                  key={provider.id}
                                  className="flex flex-col justify-between gap-2 rounded-md border border-border bg-card p-3 text-xs"
                                >
                                  <div className="space-y-1">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="font-medium text-foreground">
                                          {provider.displayName || provider.id}
                                        </span>
                                        {slug && (
                                          <span className="font-mono text-[11px] text-muted-foreground/80">
                                            {slug}
                                          </span>
                                        )}
                                        {provider.runtime && (
                                          <span className="font-mono text-[11px] text-muted-foreground/70">
                                            · {provider.runtime}
                                          </span>
                                        )}
                                      </div>
                                      <StatusBadge
                                        variant={
                                          provider.available ? "plain" : "pill"
                                        }
                                        tone={
                                          provider.available
                                            ? "success"
                                            : "warning"
                                        }
                                        size="sm"
                                        dot
                                      >
                                        {provider.available
                                          ? "Available"
                                          : "Unavailable"}
                                      </StatusBadge>
                                    </div>
                                    {provider.description && (
                                      <p className="leading-relaxed text-muted-foreground">
                                        {provider.description}
                                      </p>
                                    )}
                                  </div>
                                  {!provider.available &&
                                    provider.unavailableReason && (
                                      <div className="flex items-start gap-1.5 rounded-md border border-severity-warning/25 bg-severity-warning/10 px-2 py-1.5 text-[11.5px] text-severity-warning-text">
                                        <WarningCircle
                                          weight="regular"
                                          className="mt-0.5 size-3.5 shrink-0"
                                        />
                                        <span className="leading-relaxed">
                                          {provider.unavailableReason}
                                        </span>
                                      </div>
                                    )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {outputs.length > 0 && (
                        <div className="space-y-2">
                          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                            <span>Outputs</span>
                            <span className="font-mono text-[11px] text-muted-foreground/75 tabular-nums">
                              {outputs.length}
                            </span>
                          </div>
                          <div className="divide-y divide-border border-t border-border">
                            {outputs.map((output) => (
                              <div
                                key={output.name}
                                className="flex items-center justify-between gap-3 py-2 text-xs"
                              >
                                <div className="min-w-0 space-y-0.5">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-mono font-medium text-foreground">
                                      {output.name}
                                    </span>
                                    {output.sensitive && (
                                      <MonoChip tone="warning">
                                        <LockSimple
                                          weight="regular"
                                          className="size-3"
                                        />
                                        sensitive
                                      </MonoChip>
                                    )}
                                  </div>
                                  {output.description && (
                                    <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                                      {output.description}
                                    </p>
                                  )}
                                </div>
                                <CopyButton
                                  value={output.name}
                                  title={`Copy ${output.name}`}
                                />
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {ctPanels.length > 0 && (
                        <div className="space-y-2">
                          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                            <span>Panels</span>
                            <span className="font-mono text-[11px] text-muted-foreground/75 tabular-nums">
                              {ctPanels.length}
                            </span>
                          </div>
                          <PanelList panels={ctPanels} />
                        </div>
                      )}

                      {ctActions.length > 0 && (
                        <div className="space-y-2">
                          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                            <span>Actions</span>
                            <span className="font-mono text-[11px] text-muted-foreground/75 tabular-nums">
                              {ctActions.length}
                            </span>
                          </div>
                          <ActionList actions={ctActions} />
                        </div>
                      )}
                    </div>
                  </DisclosureItem>
                );
              })}
            </DisclosureList>
          )}
        </div>
      )}

      {(sharedPanels.length > 0 || sharedActions.length > 0) && (
        <section className="space-y-4 border-t border-border pt-8">
          <h2 className="text-xs font-medium text-muted-foreground">
            Shared extensions
          </h2>
          {sharedPanels.length > 0 && (
            <div className="space-y-2">
              <div className="text-xs font-medium text-muted-foreground">
                Panels
              </div>
              <PanelList panels={sharedPanels} />
            </div>
          )}

          {sharedActions.length > 0 && (
            <div className="space-y-2">
              <div className="text-xs font-medium text-muted-foreground">
                Actions
              </div>
              <ActionList actions={sharedActions} />
            </div>
          )}
        </section>
      )}
    </div>
  );
}
