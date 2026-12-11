import {
  Button,
  DangerZone,
  ErrorState,
  Field,
  FieldLabel,
  Input,
  SchemaForm,
  ScrollArea,
  Separator,
  Spinner,
  StatusBadge,
  schemaForm,
} from "@moonrake/ui";
import {
  ArrowUpRight,
  Check,
  CircleNotch,
  Copy,
  Eye,
  Plus,
  Trash,
} from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { envLabel } from "@/components/project/env-switcher";
import { PullSecretSelect } from "@/components/service/pull-secret-select";
import * as api from "@/lib/api";
import { type CanChecker, useCan } from "@/lib/auth";
import { useUserPreferences } from "@/lib/preferences";
import { cn } from "@/lib/utils";
import { LogsPanel } from "../logs/panel";
import { ServiceIcon } from "../node";
import {
  type CustomizeVisibilityItem,
  CustomizeVisibilityPopover,
} from "./customize-popover";
import { EventsTab } from "./events-tab";
import {
  matchesPanelServiceTypes,
  PluginPanelHost,
} from "./plugin-panel-host";
import {
  collectSiblingOutputs,
  PluginSettingsTab,
  VarRefInsertBar,
} from "./plugin-settings";
import { type DrawerTab, ServiceDrawerShell } from "./shell";
import { timeAgo } from "./timeline";

interface ServiceDrawerProps {
  project: string;
  env: string;
  serviceName: string | null;
  creating: boolean;
  createPosition?: api.Position;
  initialTab?: string;
  onClose: () => void;
  onCreated: () => void;
}

function isPluginBackedService(service?: api.Service): boolean {
  return Boolean(service?.spec.plugin && service?.spec.serviceType);
}

function hasRequiredPanelAction(
  can: CanChecker,
  pluginName: string,
  requiredAction?: string,
): boolean {
  if (!requiredAction) return true;
  const dotIdx = requiredAction.indexOf(".");
  if (dotIdx > 0) {
    return can.canAction(
      requiredAction.slice(0, dotIdx),
      requiredAction.slice(dotIdx + 1),
    );
  }
  return can.canAction(pluginName, requiredAction);
}

export function ServiceDrawer({
  project,
  env,
  serviceName,
  creating,
  createPosition,
  initialTab,
  onClose,
  onCreated,
}: ServiceDrawerProps) {
  if (creating) {
    return (
      <CreateServiceDrawer
        project={project}
        env={env}
        createPosition={createPosition}
        onClose={onClose}
        onCreated={onCreated}
      />
    );
  }
  if (!serviceName) return null;
  return (
    <InspectServiceDrawer
      project={project}
      env={env}
      serviceName={serviceName}
      initialTab={initialTab}
      onClose={onClose}
    />
  );
}

// ─── Create Service Drawer ──────────────────────────────────────────

interface PluginServiceTypeOption {
  readonly key: string;
  readonly plugin: api.Plugin;
  readonly serviceType: api.PluginServiceTypeSummary;
}

const LEGACY_APP_KEY = "__builtin__/app";

function CreateServiceDrawer({
  project,
  env,
  createPosition,
  onClose,
  onCreated,
}: {
  project: string;
  env: string;
  createPosition?: api.Position;
  onClose: () => void;
  onCreated: () => void;
}) {
  const createService = useMutation(api.services.create);
  const prefs = useUserPreferences();

  const { data: plugins = [] } = useQuery({
    ...api.plugins.list(project),
    enabled: Boolean(project),
  });
  const { data: existingServices = [] } = useQuery({
    ...api.services.list(project),
    enabled: Boolean(project),
  });
  const { data: existingInstances = [] } = useQuery({
    ...api.instances.list(project, env),
    enabled: Boolean(project && env),
  });

  const pluginTypeOptions = useMemo<PluginServiceTypeOption[]>(() => {
    const out: PluginServiceTypeOption[] = [];
    for (const plugin of plugins) {
      if (!plugin.enabled) continue;
      for (const st of plugin.status.serviceTypes ?? []) {
        out.push({
          key: `${plugin.name}/${st.id}`,
          plugin,
          serviceType: st,
        });
      }
    }
    return out;
  }, [plugins]);

  const [selectedKey, setSelectedKey] = useState<string>(LEGACY_APP_KEY);
  const [showHiddenTypes, setShowHiddenTypes] = useState(false);

  const hiddenPluginTypeCount = useMemo(
    () =>
      pluginTypeOptions.filter((opt) =>
        prefs.isServiceTypeHidden(opt.plugin.name, opt.serviceType.id),
      ).length,
    [pluginTypeOptions, prefs],
  );

  const visiblePluginTypeOptions = useMemo(
    () =>
      showHiddenTypes
        ? pluginTypeOptions
        : pluginTypeOptions.filter(
            (opt) =>
              !prefs.isServiceTypeHidden(opt.plugin.name, opt.serviceType.id),
          ),
    [pluginTypeOptions, prefs, showHiddenTypes],
  );

  const selectedPluginOption = useMemo(
    () => pluginTypeOptions.find((opt) => opt.key === selectedKey) ?? null,
    [pluginTypeOptions, selectedKey],
  );

  const schemaQuery = useQuery({
    ...api.plugins.schema(
      selectedPluginOption?.plugin.name ?? "",
      selectedPluginOption?.serviceType.id ?? "",
    ),
    enabled: selectedPluginOption !== null,
  });

  const instancesByName = useMemo(() => {
    const map = new Map<string, api.ServiceInstance>();
    for (const si of existingInstances) {
      map.set(si.name, si);
    }
    return map;
  }, [existingInstances]);

  const siblingOutputs = useMemo(
    () => collectSiblingOutputs(existingServices, instancesByName, plugins),
    [existingServices, instancesByName, plugins],
  );

  // Common fields
  const [name, setName] = useState("");
  const [displayName, setDisplayName] = useState("");

  // Legacy app fields
  const [repo, setRepo] = useState("");
  const [image, setImage] = useState("");
  const [tag, setTag] = useState("latest");
  const [pullSecret, setPullSecret] = useState<api.PullSecretRef>();
  const [port, setPort] = useState("8080");
  const [healthPath, setHealthPath] = useState("");
  const [replicas, setReplicas] = useState("1");

  // Plugin schema fields
  const [pluginSettings, setPluginSettings] = useState<Record<string, unknown>>(
    {},
  );
  const [schemaErrors, setSchemaErrors] = useState<Record<string, string>>({});
  const initializedSchemaKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!selectedPluginOption || !schemaQuery.data) return;
    if (initializedSchemaKeyRef.current === selectedPluginOption.key) return;
    initializedSchemaKeyRef.current = selectedPluginOption.key;
    setPluginSettings(schemaForm.getDefaultValues({ schema: schemaQuery.data }));
    setSchemaErrors({});
  }, [selectedPluginOption, schemaQuery.data]);

  const selectType = (key: string) => {
    setSelectedKey(key);
    initializedSchemaKeyRef.current = null;
    setPluginSettings({});
    setSchemaErrors({});
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim().toLowerCase();
    if (!cleanName) {
      toast.error("Service name is required");
      return;
    }

    if (selectedPluginOption) {
      if (schemaQuery.data) {
        const errs = schemaForm.validate({
          schema: schemaQuery.data,
          values: pluginSettings,
        });
        setSchemaErrors(errs);
        if (Object.keys(errs).length > 0) {
          toast.error("Please fix the highlighted settings fields");
          return;
        }
      }
      try {
        await createService.mutateAsync({
          project,
          name: cleanName,
          displayName: displayName.trim() || undefined,
          position: createPosition,
          plugin: selectedPluginOption.plugin.name,
          serviceType: selectedPluginOption.serviceType.id,
          schemaVersion: selectedPluginOption.serviceType.schemaVersion,
          settings: pluginSettings,
        });
        toast.success("Service created");
        onCreated();
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Failed to create service",
        );
      }
      return;
    }

    const parsedPort = Number.parseInt(port, 10);
    const parsedReplicas = Number.parseInt(replicas, 10);
    if (!repo.trim() || !image.trim() || Number.isNaN(parsedPort)) {
      toast.error("Name, GitHub repo, image, and port are required");
      return;
    }
    try {
      await createService.mutateAsync({
        project,
        name: cleanName,
        displayName: displayName.trim() || undefined,
        position: createPosition,
        port: parsedPort,
        replicas: Number.isNaN(parsedReplicas) ? 1 : parsedReplicas,
        healthCheck: healthPath.trim()
          ? { path: healthPath.trim() }
          : undefined,
        source: {
          type: "github",
          config: {
            repo: repo.trim(),
            image: image.trim(),
            tag: tag.trim() || "latest",
            pullSecret,
          },
        },
      });
      toast.success("Service created");
      onCreated();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to create service",
      );
    }
  };

  const customizeItems = useMemo<CustomizeVisibilityItem[]>(
    () =>
      pluginTypeOptions.map((opt) => ({
        key: opt.key,
        label: opt.serviceType.displayName || opt.serviceType.id,
        subtitle: `${opt.plugin.name}/${opt.serviceType.id}`,
        hidden: prefs.isServiceTypeHidden(opt.plugin.name, opt.serviceType.id),
        onToggle: () =>
          prefs.toggleServiceType(opt.plugin.name, opt.serviceType.id),
      })),
    [pluginTypeOptions, prefs],
  );

  const tabs: DrawerTab[] = [
    {
      id: "create",
      label: "New service",
      content: (
        <ScrollArea className="h-full -mr-6">
          <form
            id="create-service-form"
            onSubmit={handleCreate}
            className="space-y-4 px-5 pt-4 pr-11 pb-6"
          >
            {pluginTypeOptions.length > 0 && (
              <div className="space-y-2" data-testid="service-type-picker">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground/85">
                    Service type
                  </span>
                  <div className="flex items-center gap-1.5">
                    {hiddenPluginTypeCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowHiddenTypes((v) => !v)}
                        data-testid="service-type-show-hidden"
                        className="inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-[5px] px-2 text-[11.5px] font-medium text-muted-foreground hover:bg-muted/70 hover:text-foreground transition-colors"
                      >
                        <Eye className="size-3" weight="regular" />
                        <span>
                          {showHiddenTypes
                            ? "Hide hidden"
                            : `Show hidden (${hiddenPluginTypeCount})`}
                        </span>
                      </button>
                    )}
                    <CustomizeVisibilityPopover
                      title="Service types"
                      items={customizeItems}
                      hiddenCount={hiddenPluginTypeCount}
                      onReset={prefs.resetServiceTypes}
                      testId="service-type-customize"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => selectType(LEGACY_APP_KEY)}
                    data-testid="service-type-option-app"
                    className={cn(
                      "flex flex-col items-start rounded-lg border p-2.5 text-left transition-colors cursor-pointer",
                      selectedKey === LEGACY_APP_KEY
                        ? "border-primary bg-primary/[0.06]"
                        : "border-border hover:border-border-strong hover:bg-muted/40",
                    )}
                  >
                    <span className="text-xs font-semibold text-foreground">
                      App
                    </span>
                    <span className="mt-0.5 text-[11px] text-muted-foreground">
                      Container from a GitHub repository
                    </span>
                  </button>

                  {visiblePluginTypeOptions.map((opt) => {
                    const isHidden = prefs.isServiceTypeHidden(
                      opt.plugin.name,
                      opt.serviceType.id,
                    );
                    const isSelected = selectedKey === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => selectType(opt.key)}
                        data-testid={`service-type-option-${opt.plugin.name}-${opt.serviceType.id}`}
                        className={cn(
                          "flex flex-col items-start rounded-lg border p-2.5 text-left transition-colors cursor-pointer",
                          isSelected
                            ? "border-primary bg-primary/[0.06]"
                            : "border-border hover:border-border-strong hover:bg-muted/40",
                          isHidden && "opacity-65",
                        )}
                      >
                        <div className="flex w-full items-center justify-between gap-1.5">
                          <span className="truncate text-xs font-semibold text-foreground">
                            {opt.serviceType.displayName || opt.serviceType.id}
                          </span>
                          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                            {opt.plugin.name}
                          </span>
                        </div>
                        {opt.serviceType.description && (
                          <span className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                            {opt.serviceType.description}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
                <Separator />
              </div>
            )}

            <Field>
              <FieldLabel className="text-xs">Name (slug)</FieldLabel>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={selectedPluginOption ? selectedPluginOption.serviceType.id : "api"}
                autoFocus
                data-testid="service-name-input"
              />
            </Field>
            <Field>
              <FieldLabel className="text-xs">Display name</FieldLabel>
              <Input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Optional display name"
              />
            </Field>
            <Separator />

            {selectedPluginOption ? (
              <div className="space-y-3" data-testid="plugin-service-schema-section">
                {schemaQuery.isPending ? (
                  <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                    <Spinner className="size-3.5" />
                    <span>Loading settings schema...</span>
                  </div>
                ) : schemaQuery.isError ? (
                  <ErrorState
                    title="Failed to load schema"
                    message={
                      schemaQuery.error instanceof Error
                        ? schemaQuery.error.message
                        : "Unable to load settings schema for this service type."
                    }
                    onRetry={() => void schemaQuery.refetch()}
                  />
                ) : schemaQuery.data ? (
                  <>
                    <VarRefInsertBar
                      schema={schemaQuery.data}
                      siblingOutputs={siblingOutputs}
                      values={pluginSettings}
                      onChange={setPluginSettings}
                    />
                    <SchemaForm
                      schema={schemaQuery.data}
                      values={pluginSettings}
                      onChange={(next) => {
                        setPluginSettings(next);
                        setSchemaErrors({});
                      }}
                      errors={schemaErrors}
                      scope="service"
                      mode="create"
                      showSubmit={false}
                    />
                  </>
                ) : null}
              </div>
            ) : (
              <>
                <Field>
                  <FieldLabel className="text-xs">GitHub repository</FieldLabel>
                  <Input
                    value={repo}
                    onChange={(e) => setRepo(e.target.value)}
                    placeholder="owner/repo"
                    className="font-mono"
                    data-testid="service-repo-input"
                  />
                </Field>
                <div className="grid grid-cols-3 gap-3">
                  <Field className="col-span-2">
                    <FieldLabel className="text-xs">
                      Container image (no tag)
                    </FieldLabel>
                    <Input
                      value={image}
                      onChange={(e) => setImage(e.target.value)}
                      placeholder="ghcr.io/owner/app"
                      className="font-mono"
                      data-testid="service-image-input"
                    />
                  </Field>
                  <Field>
                    <FieldLabel className="text-xs">Tag</FieldLabel>
                    <Input
                      value={tag}
                      onChange={(e) => setTag(e.target.value)}
                      placeholder="latest"
                      className="font-mono"
                      data-testid="service-tag-input"
                    />
                  </Field>
                </div>
                <PullSecretSelect
                  project={project}
                  value={pullSecret}
                  onChange={setPullSecret}
                />
                <Separator />
                <div className="grid grid-cols-3 gap-3">
                  <Field>
                    <FieldLabel className="text-xs">Port</FieldLabel>
                    <Input
                      type="number"
                      value={port}
                      onChange={(e) => setPort(e.target.value)}
                      data-testid="service-port-input"
                    />
                  </Field>
                  <Field>
                    <FieldLabel className="text-xs">Replicas</FieldLabel>
                    <Input
                      type="number"
                      min={0}
                      value={replicas}
                      onChange={(e) => setReplicas(e.target.value)}
                    />
                  </Field>
                  <Field>
                    <FieldLabel className="text-xs">Health path</FieldLabel>
                    <Input
                      value={healthPath}
                      onChange={(e) => setHealthPath(e.target.value)}
                      placeholder="/healthz"
                      className="font-mono"
                    />
                  </Field>
                </div>
              </>
            )}
          </form>
        </ScrollArea>
      ),
    },
  ];

  const disableSubmit =
    createService.isPending ||
    (selectedPluginOption !== null &&
      (schemaQuery.isPending || schemaQuery.isError));

  return (
    <ServiceDrawerShell
      name={
        selectedPluginOption
          ? `New ${selectedPluginOption.serviceType.displayName || selectedPluginOption.serviceType.id}`
          : "New service"
      }
      icon={
        <ServiceIcon
          image={image}
          name={selectedPluginOption?.serviceType.id}
        />
      }
      tabs={tabs}
      onClose={onClose}
      footer={
        <div className="flex justify-end gap-2 border-t border-border/70 px-5 py-3">
          <Button variant="ghost" size="sm" onPress={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="create-service-form"
            size="sm"
            isDisabled={disableSubmit}
            data-testid="service-create-submit"
          >
            {createService.isPending && <CircleNotch className="animate-spin" />}
            Create service
          </Button>
        </div>
      }
    />
  );
}

// ─── Inspect Service Drawer ─────────────────────────────────────────

interface MatchedPluginPanel {
  readonly tabId: string;
  readonly prefKey: string;
  readonly plugin: api.Plugin;
  readonly panel: api.PluginPanelSummary;
}

function InspectServiceDrawer({
  project,
  env,
  serviceName,
  initialTab,
  onClose,
}: {
  project: string;
  env: string;
  serviceName: string;
  initialTab?: string;
  onClose: () => void;
}) {
  const { data: projectInfo } = useQuery({
    ...api.projects.get(project),
    enabled: Boolean(project),
  });
  const { data: service } = useQuery(api.services.get(project, serviceName));
  const { data: instance } = useQuery({
    ...api.instances.get(project, env, serviceName),
    enabled: Boolean(env),
  });
  const { data: environments = [] } = useQuery(api.environments.list(project));
  const { data: allServices = [] } = useQuery(api.services.list(project));
  const { data: allInstances = [] } = useQuery({
    ...api.instances.list(project, env),
    enabled: Boolean(project && env),
  });
  const { data: plugins = [] } = useQuery({
    ...api.plugins.list(project),
    enabled: Boolean(project),
  });

  const can = useCan(project, env);
  const prefs = useUserPreferences();

  const pluginBacked = isPluginBackedService(service);
  const defaultTab = pluginBacked ? "settings" : "overview";
  const [activeTab, setActiveTab] = useState(initialTab ?? defaultTab);

  const title = service?.spec.displayName || serviceName;
  const activeEnv = environments.find((e) => e.name === env);
  const envDisplay = activeEnv ? envLabel(activeEnv) : env;
  const phase = instance?.status.phase ?? "Pending";
  const readyCount = instance?.status.readyReplicas ?? 0;
  const desiredCount = instance?.spec.replicas ?? service?.spec.replicas ?? 1;

  const instancesByName = useMemo(() => {
    const map = new Map<string, api.ServiceInstance>();
    for (const si of allInstances) {
      map.set(si.name, si);
    }
    return map;
  }, [allInstances]);

  const otherServices = useMemo(
    () => allServices.filter((s) => s.name !== serviceName),
    [allServices, serviceName],
  );

  const siblingOutputs = useMemo(
    () => collectSiblingOutputs(otherServices, instancesByName, plugins),
    [otherServices, instancesByName, plugins],
  );

  const matchingPanels = useMemo<MatchedPluginPanel[]>(() => {
    if (!service) return [];
    const matched: MatchedPluginPanel[] = [];
    for (const plugin of plugins) {
      if (!plugin.enabled) continue;
      for (const panel of plugin.status.panels ?? []) {
        if (!matchesPanelServiceTypes(panel, plugin.name, service)) continue;
        if (!hasRequiredPanelAction(can, plugin.name, panel.requiredAction)) {
          continue;
        }
        matched.push({
          tabId: `plugin:${plugin.name}:${panel.id}`,
          prefKey: `${plugin.name}/${panel.id}`,
          plugin,
          panel,
        });
      }
    }
    return matched;
  }, [service, plugins, can]);

  const visiblePluginPanels = useMemo(
    () =>
      matchingPanels.filter(
        (entry) => !prefs.isPanelHidden(entry.plugin.name, entry.panel.id),
      ),
    [matchingPanels, prefs],
  );

  const hiddenPanelCount = matchingPanels.length - visiblePluginPanels.length;

  const customizePanelItems = useMemo<CustomizeVisibilityItem[]>(
    () =>
      matchingPanels.map((entry) => ({
        key: entry.prefKey,
        label: entry.panel.title,
        subtitle: entry.plugin.name,
        hidden: prefs.isPanelHidden(entry.plugin.name, entry.panel.id),
        onToggle: () => prefs.togglePanel(entry.plugin.name, entry.panel.id),
      })),
    [matchingPanels, prefs],
  );

  const statusMeta = (
    <div
      className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground"
      data-testid="instance-phase"
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          phase === "Running" && "bg-emerald-600 dark:bg-emerald-400",
          phase === "Failed" && "bg-rose-600 dark:bg-rose-400",
          (phase === "Pending" || phase === "Deploying") &&
            "bg-sky-600 dark:bg-sky-400 animate-pulse",
        )}
      />
      <span className="font-medium text-foreground/90">{phase}</span>
      {!pluginBacked && (
        <>
          <span className="text-muted-foreground/35">&middot;</span>
          <span className="tabular-nums">
            {readyCount}/{desiredCount}
          </span>
        </>
      )}
      {instance?.status.lastDeployedAt && (
        <>
          <span className="hidden sm:inline text-muted-foreground/35">
            &middot;
          </span>
          <span className="hidden sm:inline">
            {timeAgo(instance.status.lastDeployedAt)}
          </span>
        </>
      )}
    </div>
  );

  const builtinTabs: DrawerTab[] = pluginBacked
    ? [
        {
          id: "settings",
          label: "Settings",
          headerRight: statusMeta,
          content: service ? (
            <div className="h-full px-5 pt-4 pb-4">
              <PluginSettingsTab
                key={`${service.name}-${service.status.observedGeneration ?? 0}-${instance?.status.observedGeneration ?? 0}`}
                project={project}
                env={env}
                service={service}
                instance={instance}
                plugins={plugins}
                siblingOutputs={siblingOutputs}
                onDeleted={onClose}
              />
            </div>
          ) : null,
        },
        {
          id: "logs",
          label: "Logs",
          content: (
            <LogsPanel project={project} env={env} service={serviceName} flush />
          ),
        },
        {
          id: "events",
          label: "Events",
          content: (
            <div className="h-full px-5 py-4">
              <EventsTab project={project} env={env} service={serviceName} />
            </div>
          ),
        },
      ]
    : [
        {
          id: "overview",
          label: "Overview",
          headerRight: statusMeta,
          content: (
            <OverviewTab
              project={project}
              env={env}
              serviceName={serviceName}
              service={service}
              instance={instance}
            />
          ),
        },
        {
          id: "logs",
          label: "Logs",
          content: (
            <LogsPanel project={project} env={env} service={serviceName} flush />
          ),
        },
        {
          id: "events",
          label: "Events",
          content: (
            <div className="h-full px-5 py-4">
              <EventsTab project={project} env={env} service={serviceName} />
            </div>
          ),
        },
        {
          id: "settings",
          label: "Settings",
          content: service ? (
            <div className="h-full px-5 pt-4 pb-4">
              <SettingsTab
                project={project}
                env={env}
                service={service}
                instance={instance}
                otherServices={otherServices}
                onDeleted={onClose}
              />
            </div>
          ) : null,
        },
      ];

  const pluginTabs: DrawerTab[] = service
    ? visiblePluginPanels.map((entry) => ({
        id: entry.tabId,
        label: entry.panel.title,
        content: (
          <PluginPanelHost
            plugin={entry.plugin}
            panel={entry.panel}
            project={project}
            projectDisplayName={projectInfo?.spec.displayName}
            env={env}
            service={service}
            instance={instance}
            actionCapabilities={can.actions}
          />
        ),
      }))
    : [];

  const tabs: DrawerTab[] = [...builtinTabs, ...pluginTabs];
  const resolvedActiveTab = tabs.some((t) => t.id === activeTab)
    ? activeTab
    : (tabs[0]?.id ?? defaultTab);

  return (
    <ServiceDrawerShell
      name={title}
      icon={
        <ServiceIcon
          image={
            instance?.status.image ||
            service?.spec.source?.config.image ||
            service?.spec.serviceType
          }
          name={title}
        />
      }
      headerMeta={
        <span className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
          {envDisplay && (
            <>
              <span className="text-muted-foreground/35 select-none">/</span>
              <span>{envDisplay}</span>
            </>
          )}
          {pluginBacked && service?.spec.serviceType && (
            <StatusBadge tone="neutral" size="sm">
              {service.spec.serviceType}
            </StatusBadge>
          )}
        </span>
      }
      tabs={tabs}
      tabBarRight={
        matchingPanels.length > 0 ? (
          <CustomizeVisibilityPopover
            title="Plugin panels"
            items={customizePanelItems}
            hiddenCount={hiddenPanelCount}
            onReset={prefs.resetPanels}
            testId="service-drawer-panels-customize"
          />
        ) : undefined
      }
      activeTab={resolvedActiveTab}
      onTabChange={setActiveTab}
      onClose={onClose}
    />
  );
}

// ─── Copy Button ────────────────────────────────────────────────────

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error(`Failed to copy ${label}`);
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={copied ? `Copied ${label}` : `Copy ${label}`}
      title={copied ? "Copied" : `Copy ${label}`}
      className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/50 hover:bg-muted hover:text-foreground transition-colors focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {copied ? (
        <Check className="size-3 text-emerald-500" weight="regular" />
      ) : (
        <Copy className="size-3" weight="regular" />
      )}
    </button>
  );
}

// ─── Overview Tab ───────────────────────────────────────────────────

function OverviewTab({
  project,
  env,
  serviceName,
  service,
  instance,
}: {
  project: string;
  env: string;
  serviceName: string;
  service?: api.Service;
  instance?: api.ServiceInstance;
}) {
  const readyCond = instance?.status.conditions?.find((c) => c.type === "Ready");
  const sourceConfig = service?.spec.source?.config;
  const runningImage =
    instance?.status.image ||
    (sourceConfig
      ? `${sourceConfig.image}:${sourceConfig.tag || "latest"}`
      : "");

  const imageRepo = runningImage.split("@")[0]?.split(":")[0] || runningImage;
  const host = instance?.status.url
    ? instance.status.url.replace(/^https?:\/\//, "")
    : null;
  const pinnedDigest =
    instance?.spec.release?.type === "pin"
      ? instance.spec.release.config?.digest?.replace(/^sha256:/, "").slice(0, 7)
      : null;
  const trackTag =
    instance?.spec.release?.config?.tag ||
    sourceConfig?.tag ||
    "latest";

  return (
    <div className="flex flex-col h-full">
      {readyCond && readyCond.status !== "True" && readyCond.message && (
        <p className="border-b border-black/[0.07] px-5 py-2 text-xs text-muted-foreground shrink-0 dark:border-white/[0.07]">
          {readyCond.message}
        </p>
      )}

      {/* Single compact inline metadata bar — zero boilerplate labels or empty grid cells */}
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 border-b border-black/[0.06] px-5 py-2.5 text-[12px] shrink-0 dark:border-white/[0.06]">
        {instance?.status.url && host && (
          <a
            href={instance.status.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-medium text-foreground hover:text-primary transition-colors"
          >
            <span>{host}</span>
            <ArrowUpRight className="size-3 text-muted-foreground/65" weight="regular" />
          </a>
        )}

        {instance?.status.url && host && imageRepo && (
          <span className="text-muted-foreground/30 select-none">&middot;</span>
        )}

        {imageRepo && (
          <span className="inline-flex items-center gap-1 min-w-0">
            <span
              className="truncate font-mono text-[11.5px] text-muted-foreground"
              title={runningImage}
            >
              {imageRepo}
            </span>
            <CopyButton value={runningImage} label="image reference" />
          </span>
        )}

        <span className="text-muted-foreground/30 select-none">&middot;</span>

        <span className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-foreground/85">
          {pinnedDigest ? (
            <>
              <span>{pinnedDigest}</span>
              <span className="font-sans text-[11px] text-muted-foreground/70">
                pinned
              </span>
            </>
          ) : (
            <span>tracking {trackTag}</span>
          )}
        </span>
      </div>

      {/* Edge-to-edge full-bleed recessed log stream */}
      <div className="flex-1 min-h-0 flex flex-col">
        <LogsPanel
          project={project}
          env={env}
          service={serviceName}
          compact
          flush
        />
      </div>
    </div>
  );
}

// ─── Legacy App Settings Tab ────────────────────────────────────────

function SettingsTab({
  project,
  env,
  service,
  instance,
  otherServices,
  onDeleted,
}: {
  project: string;
  env: string;
  service: api.Service;
  instance?: api.ServiceInstance;
  otherServices: api.Service[];
  onDeleted: () => void;
}) {
  const { data: registries = [] } = useQuery(api.registries.available(project));
  const updateService = useMutation(api.services.update);
  const deleteService = useMutation(api.services.remove);
  const can = useCan(project, env);
  const canEditService = can("services.update");

  const sourceConfig = service.spec.source?.config;

  // Service default fields
  const [displayName, setDisplayName] = useState(service.spec.displayName ?? "");
  const [repo, setRepo] = useState(sourceConfig?.repo ?? "");
  const [image, setImage] = useState(sourceConfig?.image ?? "");
  const [tag, setTag] = useState(sourceConfig?.tag ?? "latest");
  const [pullSecret, setPullSecret] = useState(sourceConfig?.pullSecret);
  const [port, setPort] = useState(String(service.spec.port ?? 8080));
  const [replicas, setReplicas] = useState(String(service.spec.replicas ?? 1));
  const [healthPath, setHealthPath] = useState(service.spec.healthCheck?.path ?? "");
  const [cpu, setCpu] = useState(service.spec.resources?.cpu ?? "");
  const [memory, setMemory] = useState(service.spec.resources?.memory ?? "");
  const [svcEnv, setSvcEnv] = useState<api.EnvVar[]>(service.spec.env ?? []);

  const saveService = async () => {
    const parsedPort = Number.parseInt(port, 10);
    const parsedReplicas = Number.parseInt(replicas, 10);
    const hasResources = Boolean(cpu.trim() || memory.trim());
    try {
      await updateService.mutateAsync({
        project,
        service: service.name,
        displayName: displayName.trim(),
        port: Number.isNaN(parsedPort) ? service.spec.port : parsedPort,
        replicas: Number.isNaN(parsedReplicas) ? 1 : parsedReplicas,
        healthCheck: healthPath.trim() ? { path: healthPath.trim() } : undefined,
        clearHealthCheck: !healthPath.trim(),
        resources: hasResources
          ? {
              cpu: cpu.trim() || undefined,
              memory: memory.trim() || undefined,
            }
          : undefined,
        clearResources: !hasResources,
        source: {
          ...service.spec.source,
          type: "github",
          config: {
            repo: repo.trim(),
            image: image.trim(),
            tag: tag.trim() || "latest",
            pullSecret,
          },
        },
        env: svcEnv,
      });
      toast.success("Service settings saved");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to save service settings",
      );
    }
  };

  return (
    <ScrollArea className="h-full -mr-5">
      <div className="divide-y divide-border/70 pr-5 pb-6">
        <div className="flex items-center justify-between gap-3 pb-4">
          <div>
            <h3 className="text-[13.5px] font-medium">Service configuration</h3>
            <p className="text-xs text-muted-foreground">
              Defaults shared across environments.
            </p>
          </div>
          {canEditService && (
            <Button
              size="sm"
              className="h-7.5 px-3 text-xs shrink-0"
              isDisabled={updateService.isPending}
              onPress={saveService}
              data-testid="service-settings-save"
            >
              {updateService.isPending && <CircleNotch className="animate-spin" />}
              Save changes
            </Button>
          )}
        </div>

        {/* Source & Container */}
        <div className="py-4 space-y-3">
          <p className="text-xs font-medium text-foreground/80">Source</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field>
              <FieldLabel className="text-xs text-muted-foreground">
                Display name
              </FieldLabel>
              <Input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                disabled={!canEditService}
                className="h-8 text-xs"
              />
            </Field>
            <Field>
              <FieldLabel className="text-xs text-muted-foreground">
                GitHub repository
              </FieldLabel>
              <Input
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
                disabled={!canEditService}
                className="h-8 font-mono text-xs"
              />
            </Field>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
            <Field
              className={registries.length > 0 ? "sm:col-span-6" : "sm:col-span-9"}
            >
              <FieldLabel className="text-xs text-muted-foreground">
                Container image
              </FieldLabel>
              <Input
                value={image}
                onChange={(e) => setImage(e.target.value)}
                disabled={!canEditService}
                className="h-8 font-mono text-xs"
              />
            </Field>
            <Field
              className={registries.length > 0 ? "sm:col-span-2" : "sm:col-span-3"}
            >
              <FieldLabel className="text-xs text-muted-foreground">
                Default tag
              </FieldLabel>
              <Input
                value={tag}
                onChange={(e) => setTag(e.target.value)}
                disabled={!canEditService}
                className="h-8 font-mono text-xs"
              />
            </Field>
            <PullSecretSelect
              project={project}
              value={pullSecret}
              onChange={setPullSecret}
              compact
              disabled={!canEditService}
              className="sm:col-span-4"
            />
          </div>
        </div>

        {/* Runtime & Scaling */}
        <div className="py-4 space-y-3">
          <p className="text-xs font-medium text-foreground/80">
            Runtime &amp; scaling
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            <Field>
              <FieldLabel className="text-xs text-muted-foreground">Port</FieldLabel>
              <Input
                type="number"
                value={port}
                onChange={(e) => setPort(e.target.value)}
                disabled={!canEditService}
                className="h-8 font-mono text-xs"
              />
            </Field>
            <Field>
              <FieldLabel className="text-xs text-muted-foreground">
                Replicas
              </FieldLabel>
              <Input
                type="number"
                min={0}
                value={replicas}
                onChange={(e) => setReplicas(e.target.value)}
                disabled={!canEditService}
                className="h-8 font-mono text-xs"
              />
            </Field>
            <Field>
              <FieldLabel className="text-xs text-muted-foreground">
                Health path
              </FieldLabel>
              <Input
                value={healthPath}
                onChange={(e) => setHealthPath(e.target.value)}
                disabled={!canEditService}
                placeholder="/healthz"
                className="h-8 font-mono text-xs"
              />
            </Field>
            <Field>
              <FieldLabel className="text-xs text-muted-foreground">CPU</FieldLabel>
              <Input
                value={cpu}
                onChange={(e) => setCpu(e.target.value)}
                disabled={!canEditService}
                className="h-8 font-mono text-xs"
                placeholder="250m"
              />
            </Field>
            <Field>
              <FieldLabel className="text-xs text-muted-foreground">
                Memory
              </FieldLabel>
              <Input
                value={memory}
                onChange={(e) => setMemory(e.target.value)}
                disabled={!canEditService}
                className="h-8 font-mono text-xs"
                placeholder="256Mi"
              />
            </Field>
          </div>
        </div>

        {/* Environment Variables */}
        <div className="py-4">
          <EnvVarEditor
            vars={svcEnv}
            onChange={setSvcEnv}
            otherServices={otherServices}
            readOnly={!canEditService}
          />
        </div>

        {instance && (
          <div className="py-4">
            <InstanceOverridesSection
              key={`${env}-${instance.name}-${instance.status.observedGeneration ?? 0}`}
              project={project}
              env={env}
              service={service}
              instance={instance}
            />
          </div>
        )}

        {can("services.delete") && (
          <div className="pt-4">
            <DangerZone
              title="Delete service"
              description="Removes this Service and its ServiceInstances across all environments."
              action="Delete service"
              disabled={deleteService.isPending}
              onAction={async () => {
                await deleteService.mutateAsync({
                  project,
                  service: service.name,
                });
                onDeleted();
              }}
              confirmTitle="Delete service?"
              confirmDescription={`This will permanently delete ${service.name} and all its running instances.`}
              confirmInput={service.name}
            />
          </div>
        )}
      </div>
    </ScrollArea>
  );
}

function InstanceOverridesSection({
  project,
  env,
  service,
  instance,
}: {
  project: string;
  env: string;
  service: api.Service;
  instance: api.ServiceInstance;
}) {
  const updateInstance = useMutation(api.instances.update);
  const can = useCan(project, env);
  const canDeploy = can("instances.deploy");
  const canScale = can("instances.scale");
  const canUpdate = can("instances.update");
  const [domainsText, setDomainsText] = useState(
    (instance.spec.domains ?? []).join("\n"),
  );
  const [overrideReplicas, setOverrideReplicas] = useState(
    instance.spec.replicas !== undefined ? String(instance.spec.replicas) : "",
  );
  const [releaseType, setReleaseType] = useState<api.ReleaseType>(
    instance.spec.release?.type ?? "track",
  );
  const [releaseTag, setReleaseTag] = useState(
    instance.spec.release?.config?.tag ?? "",
  );
  const [releaseDigest, setReleaseDigest] = useState(
    instance.spec.release?.config?.digest ?? "",
  );

  const saveInstance = async () => {
    const domains = domainsText
      .split(/\r?\n/)
      .map((d) => d.trim())
      .filter(Boolean);
    const trimmedReplicas = overrideReplicas.trim();
    const parsedReplicas = trimmedReplicas
      ? Number.parseInt(trimmedReplicas, 10)
      : undefined;

    const release: api.Release =
      releaseType === "pin"
        ? { type: "pin", config: { digest: releaseDigest.trim() } }
        : {
            type: "track",
            config: releaseTag.trim() ? { tag: releaseTag.trim() } : undefined,
          };

    try {
      // Send only what the user may change: deploy covers the release,
      // scale the replicas, and editing everything else.
      await updateInstance.mutateAsync({
        project,
        env,
        service: service.name,
        release: canDeploy ? release : undefined,
        domains: canUpdate ? domains : undefined,
        replicas:
          canScale && parsedReplicas !== undefined && !Number.isNaN(parsedReplicas)
            ? parsedReplicas
            : undefined,
        clearReplicas: canScale && trimmedReplicas === "",
      });
      toast.success("Environment overrides saved");
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Failed to save environment overrides",
      );
    }
  };

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold">Environment overrides ({env})</h3>
      <div className="grid grid-cols-3 gap-3">
        <Field>
          <FieldLabel className="text-xs">Release mode</FieldLabel>
          <select
            value={releaseType}
            onChange={(e) =>
              setReleaseType(e.target.value === "pin" ? "pin" : "track")
            }
            disabled={!canDeploy}
            className="h-9 w-full rounded-md border bg-background px-3 text-sm disabled:opacity-50"
          >
            <option value="track">Track tag</option>
            <option value="pin">Pin digest</option>
          </select>
        </Field>
        {releaseType === "track" ? (
          <Field className="col-span-2">
            <FieldLabel className="text-xs">Tag override (optional)</FieldLabel>
            <Input
              value={releaseTag}
              onChange={(e) => setReleaseTag(e.target.value)}
              disabled={!canDeploy}
              placeholder="Inherits Service tag"
              className="font-mono"
            />
          </Field>
        ) : (
          <Field className="col-span-2">
            <FieldLabel className="text-xs">Pinned digest</FieldLabel>
            <Input
              value={releaseDigest}
              onChange={(e) => setReleaseDigest(e.target.value)}
              disabled={!canDeploy}
              placeholder="sha256:..."
              className="font-mono"
            />
          </Field>
        )}
      </div>
      <Field>
        <FieldLabel className="text-xs">
          Replicas override (leave blank to inherit)
        </FieldLabel>
        <Input
          type="number"
          min={0}
          value={overrideReplicas}
          onChange={(e) => setOverrideReplicas(e.target.value)}
          disabled={!canScale}
          placeholder={String(service.spec.replicas ?? 1)}
        />
      </Field>
      <Field>
        <FieldLabel className="text-xs">Domains (one per line)</FieldLabel>
        <textarea
          value={domainsText}
          onChange={(e) => setDomainsText(e.target.value)}
          disabled={!canUpdate}
          rows={3}
          placeholder="api.example.com"
          className="w-full rounded-md border bg-background px-3 py-2 font-mono text-xs disabled:opacity-50"
        />
      </Field>
      {(canDeploy || canScale || canUpdate) && (
        <Button
          size="sm"
          variant="outline"
          isDisabled={updateInstance.isPending}
          onPress={saveInstance}
          data-testid="instance-settings-save"
        >
          {updateInstance.isPending && <CircleNotch className="animate-spin" />}
          Save environment overrides
        </Button>
      )}
    </div>
  );
}

// ─── Inline EnvVar Editor (plain / serviceRef / secretRef) ──────────

function EnvVarEditor({
  vars,
  onChange,
  otherServices,
  readOnly = false,
}: {
  vars: api.EnvVar[];
  onChange: (next: api.EnvVar[]) => void;
  otherServices: api.Service[];
  readOnly?: boolean;
}) {
  const keyInputRef = useRef<HTMLInputElement>(null);
  const [newName, setNewName] = useState("");
  const [kind, setKind] = useState<"value" | "serviceRef" | "secretRef">("value");
  const [newValue, setNewValue] = useState("");
  const [refService, setRefService] = useState(otherServices[0]?.name ?? "");
  const [refOutput, setRefOutput] = useState<api.ServiceOutput>("internalUrl");
  const [secretName, setSecretName] = useState("");
  const [secretKey, setSecretKey] = useState("");

  const addVar = () => {
    const cleanName = newName.trim();
    if (!cleanName) return;
    let entry: api.EnvVar;
    if (kind === "serviceRef") {
      if (!refService) return;
      entry = {
        name: cleanName,
        valueFrom: { serviceRef: { name: refService, output: refOutput } },
      };
    } else if (kind === "secretRef") {
      if (!secretName.trim() || !secretKey.trim()) return;
      entry = {
        name: cleanName,
        valueFrom: {
          secretRef: { name: secretName.trim(), key: secretKey.trim() },
        },
      };
    } else {
      entry = { name: cleanName, value: newValue };
    }
    const filtered = vars.filter((v) => v.name !== cleanName);
    onChange([...filtered, entry]);
    setNewName("");
    setNewValue("");
    setSecretName("");
    setSecretKey("");
    keyInputRef.current?.focus();
  };

  const handleEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addVar();
    }
  };

  return (
    <div className="space-y-2.5">
      <p className="text-xs font-medium text-foreground/80">
        Environment variables
      </p>
      {vars.length > 0 && (
        <div className="divide-y divide-border/70 rounded-md border border-border/80 text-xs">
          {vars.map((v) => (
            <div
              key={v.name}
              className="flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-muted/40 transition-colors"
            >
              <span className="font-mono font-medium text-foreground">
                {v.name}
              </span>
              <span className="font-mono truncate flex-1 text-right">
                {v.value !== undefined ? (
                  <span className="text-muted-foreground">{v.value}</span>
                ) : v.valueFrom?.serviceRef ? (
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground/85">
                    {v.valueFrom.serviceRef.name}.{v.valueFrom.serviceRef.output}
                  </span>
                ) : v.valueFrom?.secretRef ? (
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                    secret:{v.valueFrom.secretRef.name}/
                    {v.valueFrom.secretRef.key}
                  </span>
                ) : (
                  ""
                )}
              </span>
              {!readOnly && (
                <button
                  type="button"
                  aria-label={`Remove ${v.name}`}
                  className="cursor-pointer rounded p-0.5 text-muted-foreground hover:text-destructive transition-colors"
                  onClick={() => onChange(vars.filter((x) => x.name !== v.name))}
                >
                  <Trash className="size-3.5" weight="regular" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {!readOnly && (
        <div className="grid grid-cols-12 gap-2">
          <Input
            ref={keyInputRef}
            className="col-span-4 h-8 font-mono text-xs"
            placeholder="KEY"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={handleEnter}
          />
          <select
            className="col-span-3 h-8 cursor-pointer rounded-md border bg-background px-2 text-xs"
            value={kind}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "value" || v === "serviceRef" || v === "secretRef") {
                setKind(v);
              }
            }}
          >
            <option value="value">Value</option>
            {otherServices.length > 0 && (
              <option value="serviceRef">Service ref</option>
            )}
            <option value="secretRef">Secret ref</option>
          </select>

          {kind === "value" && (
            <Input
              className="col-span-4 h-8 font-mono text-xs"
              placeholder="value"
              value={newValue}
              onChange={(e) => setNewValue(e.target.value)}
              onKeyDown={handleEnter}
            />
          )}
          {kind === "serviceRef" && (
            <div className="col-span-4 flex gap-1">
              <select
                className="h-8 flex-1 cursor-pointer rounded-md border bg-background px-1.5 text-xs"
                value={refService}
                onChange={(e) => setRefService(e.target.value)}
              >
                {otherServices.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                  </option>
                ))}
              </select>
              <select
                className="h-8 cursor-pointer rounded-md border bg-background px-1.5 text-xs"
                value={refOutput}
                onChange={(e) => {
                  const v = e.target.value;
                  if (
                    v === "host" ||
                    v === "port" ||
                    v === "internalUrl" ||
                    v === "url"
                  ) {
                    setRefOutput(v);
                  }
                }}
              >
                <option value="internalUrl">internalUrl</option>
                <option value="host">host</option>
                <option value="port">port</option>
                <option value="url">url</option>
              </select>
            </div>
          )}
          {kind === "secretRef" && (
            <div className="col-span-4 flex gap-1">
              <Input
                className="h-8 font-mono text-xs"
                placeholder="secret"
                value={secretName}
                onChange={(e) => setSecretName(e.target.value)}
                onKeyDown={handleEnter}
              />
              <Input
                className="h-8 font-mono text-xs"
                placeholder="key"
                value={secretKey}
                onChange={(e) => setSecretKey(e.target.value)}
                onKeyDown={handleEnter}
              />
            </div>
          )}
          <Button
            type="button"
            size="icon-sm"
            variant="outline"
            aria-label="Add environment variable"
            className="col-span-1 h-8 w-full"
            onPress={addVar}
          >
            <Plus className="size-3.5" weight="regular" />
          </Button>
        </div>
      )}
    </div>
  );
}
