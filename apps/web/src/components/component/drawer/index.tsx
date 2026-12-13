import { EmptyState, MonoChip, StatusBadge } from "@moonrake/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { changesetUtils } from "@/components/changeset";
import { envLabel } from "@/components/project/env-switcher";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { pluginPanels } from "@/lib/plugins/panels";
import { useUserPreferences } from "@/lib/preferences";
import { cn } from "@/lib/utils";
import { LogsPanel } from "../logs/panel";
import { ComponentIcon } from "../node";
import { CreateComponentDrawer } from "./create-drawer";
import {
  type CustomizeVisibilityItem,
  CustomizeVisibilityPopover,
} from "./customize-popover";
import { EventsTab } from "./events-tab";
import { drawerKeys } from "./keys";
import { OverviewTab } from "./overview-tab";
import { PluginPanelHost, useLoadedPluginEntries } from "./plugin-panel-host";
import { collectSiblingOutputs, PluginSettingsTab } from "./plugin-settings";
import { SettingsTab } from "./settings-tab";
import { ComponentDrawerShell, type DrawerTab } from "./shell";
import { timeAgo } from "./time";

interface ComponentDrawerProps {
  project: string;
  env: string;
  componentName: string | null;
  creating: boolean;
  createPosition?: api.Position;
  initialTab?: string;
  onClose: () => void;
  onCreated: () => void;
}

function isPluginBackedComponent(component?: api.Component): boolean {
  return Boolean(component?.spec.plugin && component?.spec.componentType);
}

export function ComponentDrawer({
  project,
  env,
  componentName,
  creating,
  createPosition,
  initialTab,
  onClose,
  onCreated,
}: ComponentDrawerProps) {
  if (creating) {
    return (
      <CreateComponentDrawer
        project={project}
        env={env}
        createPosition={createPosition}
        onClose={onClose}
        onCreated={onCreated}
      />
    );
  }
  if (!componentName) return null;
  return (
    <InspectComponentDrawer
      project={project}
      env={env}
      componentName={componentName}
      initialTab={initialTab}
      onClose={onClose}
    />
  );
}

// ─── Inspect Component Drawer ───────────────────────────────────────

function InspectComponentDrawer({
  project,
  env,
  componentName,
  initialTab,
  onClose,
}: {
  project: string;
  env: string;
  componentName: string;
  initialTab?: string;
  onClose: () => void;
}) {
  const can = useCan(project, env);
  const canReadChangesets = can("changesets.read");

  const { data: projectInfo } = useQuery({
    ...api.projects.get(project),
    enabled: Boolean(project),
  });
  const { data: allLiveComponents = [] } = useQuery(
    api.components.list(project),
  );
  const { data: changeset } = useQuery({
    ...api.changesets.get(project, env),
    enabled: Boolean(project && env && canReadChangesets),
  });

  const stagedChanges = useMemo(
    () => changeset?.changes ?? [],
    [changeset?.changes],
  );
  const stagedCompChange = useMemo(
    () =>
      changesetUtils.findChange({
        changes: stagedChanges,
        kind: "component",
        name: componentName,
      }),
    [stagedChanges, componentName],
  );
  const stagedInstChange = useMemo(
    () =>
      changesetUtils.findChange({
        changes: stagedChanges,
        kind: "instance",
        name: componentName,
      }),
    [stagedChanges, componentName],
  );
  const liveFromList = useMemo(
    () => allLiveComponents.find((c) => c.name === componentName),
    [allLiveComponents, componentName],
  );
  const isStagedNew = !liveFromList && stagedCompChange?.operation === "create";

  const { data: liveComponentQuery } = useQuery({
    ...api.components.get(project, componentName),
    enabled: Boolean(project && componentName) && !isStagedNew,
  });
  const { data: liveInstance } = useQuery({
    ...api.instances.get(project, env, componentName),
    enabled: Boolean(project && env && componentName) && !isStagedNew,
  });
  const { data: environments = [] } = useQuery(api.environments.list(project));
  const { data: allInstances = [] } = useQuery({
    ...api.instances.list(project, env),
    enabled: Boolean(project && env),
  });
  const { data: plugins = [] } = useQuery({
    ...api.plugins.list(project),
    enabled: Boolean(project),
  });

  const component = useMemo<api.Component | undefined>(() => {
    const live = liveComponentQuery ?? liveFromList;
    if (live) {
      if (stagedCompChange && stagedCompChange.operation !== "delete") {
        return changesetUtils.applyComponentPatch({
          component: live,
          patch: stagedCompChange.patch,
        });
      }
      return live;
    }
    if (stagedCompChange && stagedCompChange.operation === "create") {
      return changesetUtils.synthesizeStagedComponent({
        change: stagedCompChange,
      });
    }
    return undefined;
  }, [liveComponentQuery, liveFromList, stagedCompChange]);

  const instance = useMemo<api.Instance | undefined>(() => {
    if (!liveInstance) return undefined;
    if (stagedInstChange && stagedInstChange.operation !== "delete") {
      return changesetUtils.applyInstancePatch({
        instance: liveInstance,
        patch: stagedInstChange.patch,
      });
    }
    return liveInstance;
  }, [liveInstance, stagedInstChange]);

  const allComponents = useMemo(
    () =>
      changesetUtils.mergeComponents({
        live: allLiveComponents,
        changes: stagedChanges,
      }),
    [allLiveComponents, stagedChanges],
  );

  const stagedOp = useMemo(
    () =>
      changesetUtils.getComponentStagedOp({
        name: componentName,
        changes: stagedChanges,
      }),
    [componentName, stagedChanges],
  );

  const prefs = useUserPreferences();
  const loadedPluginEntries = useLoadedPluginEntries(plugins);

  const pluginBacked = isPluginBackedComponent(component);
  const defaultTab = isStagedNew || pluginBacked ? "settings" : "overview";
  const [activeTab, setActiveTab] = useState(initialTab ?? defaultTab);

  const title = component?.spec.displayName || componentName;
  const activeEnv = environments.find((e) => e.name === env);
  const envDisplay = activeEnv ? envLabel(activeEnv) : env;
  const phase = instance?.status.phase ?? "Pending";
  const readyCount = instance?.status.readyReplicas ?? 0;
  const desiredCount = instance?.spec.replicas ?? component?.spec.replicas ?? 1;

  const instancesByName = useMemo(
    () =>
      changesetUtils.mergeInstances({
        live: allInstances,
        changes: stagedChanges,
      }),
    [allInstances, stagedChanges],
  );

  const otherComponents = useMemo(
    () => allComponents.filter((c) => c.name !== componentName),
    [allComponents, componentName],
  );

  const siblingOutputs = useMemo(
    () => collectSiblingOutputs(otherComponents, instancesByName, plugins),
    [otherComponents, instancesByName, plugins],
  );

  const mergedSettings = useMemo(
    () =>
      pluginPanels.deepMergeSettings(
        component?.spec.settings,
        instance?.spec.settings,
      ),
    [component?.spec.settings, instance?.spec.settings],
  );

  const componentVariables = useMemo(
    () =>
      pluginPanels.resolveComponentVariables({
        projectVariables: projectInfo?.spec.variables,
        envVariables: activeEnv?.spec.variables,
        componentEnv: component?.spec.env,
        instanceEnv: instance?.spec.env,
      }),
    [
      projectInfo?.spec.variables,
      activeEnv?.spec.variables,
      component?.spec.env,
      instance?.spec.env,
    ],
  );

  const panelResolution = useMemo(() => {
    if (!component || isStagedNew) return null;
    return pluginPanels.resolveDrawerPluginPanels({
      plugins,
      loadedEntries: loadedPluginEntries,
      component,
      project,
      environment: env,
      settings: mergedSettings,
      actionCapabilities: can.actions,
      isPanelHidden: prefs.isPanelHidden,
    });
  }, [
    component,
    isStagedNew,
    plugins,
    loadedPluginEntries,
    project,
    env,
    mergedSettings,
    can.actions,
    prefs.isPanelHidden,
  ]);

  const allMatchedPanels = useMemo(
    () => panelResolution?.allMatchedPanels ?? [],
    [panelResolution],
  );
  const visibleComponentPanels = useMemo(
    () => panelResolution?.visibleComponentPanels ?? [],
    [panelResolution],
  );
  const visibleSharedPanels = useMemo(
    () => panelResolution?.visibleSharedPanels ?? [],
    [panelResolution],
  );
  const hiddenPanelCount = panelResolution?.hiddenPanelCount ?? 0;

  const customizePanelItems = useMemo<CustomizeVisibilityItem[]>(
    () =>
      allMatchedPanels.map((entry) => ({
        key: entry.prefKey,
        label: entry.panel.title,
        subtitle: entry.plugin.name,
        hidden: prefs.isPanelHidden(entry.plugin.name, entry.panel.id),
        onToggle: () => prefs.togglePanel(entry.plugin.name, entry.panel.id),
      })),
    [allMatchedPanels, prefs],
  );

  const statusMeta = isStagedNew ? (
    <div
      className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground"
      data-testid="instance-phase"
    >
      <StatusBadge tone="success" size="sm">
        New &middot; Staged
      </StatusBadge>
    </div>
  ) : (
    <div
      className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground"
      data-testid="instance-phase"
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          phase === "Running" && "bg-severity-success",
          phase === "Failed" && "bg-severity-critical",
          (phase === "Pending" || phase === "Deploying") &&
            "bg-severity-info animate-pulse",
          phase !== "Running" &&
            phase !== "Failed" &&
            phase !== "Pending" &&
            phase !== "Deploying" &&
            "bg-muted-foreground/60",
        )}
      />
      <span className="font-medium text-foreground/90">{phase}</span>
      {!pluginBacked && (
        <>
          <span className="text-muted-foreground/35">&middot;</span>
          <span className="font-mono tabular-nums">
            {readyCount}/{desiredCount}
          </span>
        </>
      )}
      {instance?.status.lastDeployedAt && (
        <>
          <span className="hidden sm:inline text-muted-foreground/35">
            &middot;
          </span>
          <span className="hidden sm:inline font-mono tabular-nums">
            {timeAgo(instance.status.lastDeployedAt)}
          </span>
        </>
      )}
    </div>
  );

  const stagedVersionKey = `${stagedCompChange?.updatedAt ?? ""}:${stagedInstChange?.updatedAt ?? ""}:${JSON.stringify(stagedCompChange?.patch ?? null)}:${JSON.stringify(stagedInstChange?.patch ?? null)}`;

  const stagedNotDeployedEmpty = (
    <div className="flex h-full items-center justify-center px-5 py-8">
      <EmptyState
        compact
        title="Not deployed yet"
        description="Deploy to view live status and logs"
      />
    </div>
  );

  const stagedBanner = stagedOp ? (
    <div
      className={cn(
        "flex items-center justify-between gap-2 border-b border-border px-5 py-2 text-xs",
        stagedOp === "delete"
          ? "bg-severity-critical/8 text-severity-critical-text"
          : stagedOp === "create"
            ? "bg-severity-success/8 text-severity-success-text"
            : "bg-severity-warning/8 text-severity-warning-text",
      )}
    >
      <span>
        {stagedOp === "create"
          ? "Staged for creation — deploy to apply and view live status."
          : stagedOp === "delete"
            ? "Scheduled for removal — deploy to permanently delete this component."
            : "Staged changes pending — deploy to apply updates."}
      </span>
    </div>
  ) : undefined;

  const builtinTabs: DrawerTab[] = pluginBacked
    ? [
        {
          id: "settings",
          label: "Settings",
          headerRight: statusMeta,
          content: component ? (
            <div className="h-full px-5 pt-4 pb-4">
              <PluginSettingsTab
                key={`${env}-${component.name}-${component.status.observedGeneration ?? 0}-${instance?.status.observedGeneration ?? 0}-${stagedVersionKey}`}
                project={project}
                env={env}
                component={component}
                instance={instance}
                plugins={plugins}
                siblingOutputs={siblingOutputs}
                isStagedNew={isStagedNew}
                onDeleted={onClose}
              />
            </div>
          ) : null,
        },
        ...(isStagedNew
          ? [
              {
                id: "logs",
                label: "Logs",
                content: stagedNotDeployedEmpty,
              },
              {
                id: "events",
                label: "Events",
                content: stagedNotDeployedEmpty,
              },
            ]
          : [
              {
                id: "logs",
                label: "Logs",
                content: (
                  <LogsPanel
                    project={project}
                    env={env}
                    component={componentName}
                    flush
                  />
                ),
              },
              {
                id: "events",
                label: "Events",
                content: (
                  <div className="h-full px-5 py-4">
                    <EventsTab
                      project={project}
                      env={env}
                      component={componentName}
                    />
                  </div>
                ),
              },
            ]),
      ]
    : [
        {
          id: "overview",
          label: "Overview",
          headerRight: statusMeta,
          content: isStagedNew ? (
            stagedNotDeployedEmpty
          ) : (
            <OverviewTab
              project={project}
              env={env}
              componentName={componentName}
              component={component}
              instance={instance}
            />
          ),
        },
        {
          id: "logs",
          label: "Logs",
          content: isStagedNew ? (
            stagedNotDeployedEmpty
          ) : (
            <LogsPanel
              project={project}
              env={env}
              component={componentName}
              flush
            />
          ),
        },
        {
          id: "events",
          label: "Events",
          content: isStagedNew ? (
            stagedNotDeployedEmpty
          ) : (
            <div className="h-full px-5 py-4">
              <EventsTab
                project={project}
                env={env}
                component={componentName}
              />
            </div>
          ),
        },
        {
          id: "settings",
          label: "Settings",
          headerRight: isStagedNew ? statusMeta : undefined,
          content: component ? (
            <div className="h-full px-5 pt-4 pb-4">
              <SettingsTab
                key={drawerKeys.settingsTab({ component, stagedVersionKey })}
                project={project}
                env={env}
                component={component}
                instance={instance}
                otherComponents={otherComponents}
                isStagedNew={isStagedNew}
                stagedInstanceKey={stagedVersionKey}
                onDeleted={onClose}
              />
            </div>
          ) : null,
        },
      ];

  const allTabIds = [
    ...visibleComponentPanels.map((entry) => entry.tabId),
    ...builtinTabs.map((tab) => tab.id),
    ...visibleSharedPanels.map((entry) => entry.tabId),
  ];
  const resolvedActiveTab = allTabIds.includes(activeTab)
    ? activeTab
    : (allTabIds[0] ?? defaultTab);

  const toPluginDrawerTab = (
    entry: (typeof visibleComponentPanels)[number],
  ): DrawerTab => ({
    id: entry.tabId,
    label: entry.panel.title,
    content: component ? (
      <PluginPanelHost
        plugin={entry.plugin}
        panel={entry.panel}
        entryCacheKey={entry.entryCacheKey}
        active={resolvedActiveTab === entry.tabId}
        project={project}
        env={env}
        component={component}
        instance={instance}
        settings={mergedSettings}
        variables={componentVariables}
        allowedActions={entry.allowedActions}
      />
    ) : null,
  });

  const componentPluginTabs: DrawerTab[] = component
    ? visibleComponentPanels.map(toPluginDrawerTab)
    : [];
  const sharedPluginTabs: DrawerTab[] = component
    ? visibleSharedPanels.map(toPluginDrawerTab)
    : [];

  const tabs: DrawerTab[] = pluginPanels
    .buildDrawerTabOrder({
      componentTabs: componentPluginTabs,
      coreTabs: builtinTabs,
      sharedTabs: sharedPluginTabs,
    })
    .map(({ tab, dividerBefore }) =>
      dividerBefore ? { ...tab, dividerBefore: true } : tab,
    );

  return (
    <ComponentDrawerShell
      name={title}
      icon={
        <ComponentIcon
          image={
            instance?.status.image ||
            component?.spec.source?.config.image ||
            component?.spec.componentType
          }
          name={title}
        />
      }
      headerMeta={
        <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
          {envDisplay && (
            <>
              <span className="shrink-0 text-muted-foreground/35 select-none">
                /
              </span>
              <span className="truncate">{envDisplay}</span>
            </>
          )}
          {pluginBacked && component?.spec.componentType && (
            <MonoChip className="shrink-0">
              {component.spec.componentType}
            </MonoChip>
          )}
          {pluginBacked &&
            (instance?.status.provider ||
              instance?.spec.provider ||
              component?.spec.provider) && (
              <MonoChip
                tone="muted"
                className="shrink-0"
                title="Provisioning provider"
              >
                {instance?.status.provider ||
                  instance?.spec.provider ||
                  component?.spec.provider}
              </MonoChip>
            )}
        </span>
      }
      tabs={tabs}
      defaultTab={defaultTab}
      banner={stagedBanner}
      tabBarRight={
        allMatchedPanels.length > 0 ? (
          <CustomizeVisibilityPopover
            title="Plugin panels"
            items={customizePanelItems}
            hiddenCount={hiddenPanelCount}
            onReset={prefs.resetPanels}
            testId="component-drawer-panels-customize"
          />
        ) : undefined
      }
      activeTab={resolvedActiveTab}
      onTabChange={setActiveTab}
      onClose={onClose}
    />
  );
}
