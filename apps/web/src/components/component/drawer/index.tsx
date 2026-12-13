import {
  Button,
  CopyButton,
  DangerZone,
  EmptyState,
  ErrorState,
  Field,
  FieldError,
  FieldLabel,
  Input,
  MonoChip,
  SchemaForm,
  ScrollArea,
  SectionCard,
  SectionCardContent,
  SectionCardFooter,
  SectionCardHeader,
  Select,
  Separator,
  Spinner,
  StatusBadge,
  schemaForm,
  Textarea,
} from "@moonrake/ui";
import { ArrowUpRight, Eye, Plus, Trash } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { changesetUtils } from "@/components/changeset";
import { PullSecretSelect } from "@/components/component/pull-secret-select";
import { envLabel } from "@/components/project/env-switcher";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { pluginPanels } from "@/lib/plugins/panels";
import { useUserPreferences } from "@/lib/preferences";
import { slug } from "@/lib/slug";
import { cn } from "@/lib/utils";
import { LogsPanel } from "../logs/panel";
import { ComponentIcon } from "../node";
import {
  type CustomizeVisibilityItem,
  CustomizeVisibilityPopover,
} from "./customize-popover";
import { EventsTab } from "./events-tab";
import { InstanceSecretsSection } from "./instance-secrets-section";
import { PluginPanelHost, useLoadedPluginEntries } from "./plugin-panel-host";
import {
  collectSiblingOutputs,
  PluginSettingsTab,
  VarRefInsertBar,
} from "./plugin-settings";
import { ComponentDrawerShell, type DrawerTab } from "./shell";
import { timeAgo } from "./timeline";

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

// ─── Create Component Drawer ────────────────────────────────────────

interface PluginComponentTypeOption {
  readonly key: string;
  readonly plugin: api.Plugin;
  readonly componentType: api.PluginComponentTypeSummary;
}

const LEGACY_APP_KEY = "__builtin__/app";

function CreateComponentDrawer({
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
  const createComponent = useMutation(api.components.create);
  const stageChange = useMutation(api.changesets.stage);
  const can = useCan(project, env);
  const canStage = Boolean(env) && can("changesets.write");
  const prefs = useUserPreferences();

  const { data: plugins = [] } = useQuery({
    ...api.plugins.list(project),
    enabled: Boolean(project),
  });
  const { data: liveComponents = [] } = useQuery({
    ...api.components.list(project),
    enabled: Boolean(project),
  });
  const { data: existingInstances = [] } = useQuery({
    ...api.instances.list(project, env),
    enabled: Boolean(project && env),
  });
  const { data: changeset } = useQuery({
    ...api.changesets.get(project, env),
    enabled: Boolean(project && env && can("changesets.read")),
  });

  const existingComponents = useMemo(
    () =>
      changesetUtils.mergeComponents({
        live: liveComponents,
        changes: changeset?.changes ?? [],
      }),
    [liveComponents, changeset?.changes],
  );

  const pluginTypeOptions = useMemo<PluginComponentTypeOption[]>(() => {
    const out: PluginComponentTypeOption[] = [];
    for (const plugin of plugins) {
      if (!plugin.enabled) continue;
      for (const ct of plugin.status.componentTypes ?? []) {
        out.push({
          key: `${plugin.name}/${ct.id}`,
          plugin,
          componentType: ct,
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
        prefs.isComponentTypeHidden(opt.plugin.name, opt.componentType.id),
      ).length,
    [pluginTypeOptions, prefs],
  );

  const visiblePluginTypeOptions = useMemo(
    () =>
      showHiddenTypes
        ? pluginTypeOptions
        : pluginTypeOptions.filter(
            (opt) =>
              !prefs.isComponentTypeHidden(
                opt.plugin.name,
                opt.componentType.id,
              ),
          ),
    [pluginTypeOptions, prefs, showHiddenTypes],
  );

  const selectedPluginOption = useMemo(
    () => pluginTypeOptions.find((opt) => opt.key === selectedKey) ?? null,
    [pluginTypeOptions, selectedKey],
  );

  // Common fields
  const [displayName, setDisplayName] = useState("");
  const [componentSlug, setComponentSlug] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [slugError, setSlugError] = useState<string | null>(null);
  const slugEditedRef = useRef(false);
  const slugInputRef = useRef<HTMLInputElement>(null);

  const existingComponentSlugs = useMemo(
    () => existingComponents.map((c) => c.name),
    [existingComponents],
  );

  const liveSlugConflict = useMemo(() => {
    const trimmed = componentSlug.trim().toLowerCase();
    if (!trimmed) return null;
    if (existingComponentSlugs.some((s) => s.toLowerCase() === trimmed)) {
      return `Slug "${trimmed}" is already in use — modify the slug to continue`;
    }
    return null;
  }, [componentSlug, existingComponentSlugs]);

  const visibleSlugError = slugError ?? liveSlugConflict;

  // Legacy app fields
  const [repo, setRepo] = useState("");
  const [image, setImage] = useState("");
  const [tag, setTag] = useState("latest");
  const [pullSecret, setPullSecret] = useState<api.PullSecretRef>();
  const [port, setPort] = useState("8080");
  const [healthPath, setHealthPath] = useState("");
  const [replicas, setReplicas] = useState("1");

  // Plugin schema fields
  const [selectedProvider, setSelectedProvider] = useState<string>("");
  const [pluginSettings, setPluginSettings] = useState<Record<string, unknown>>(
    {},
  );
  const [schemaErrors, setSchemaErrors] = useState<Record<string, string>>({});
  const initializedSchemaKeyRef = useRef<string | null>(null);

  const providers = selectedPluginOption?.componentType.providers ?? [];
  const availableProviders = providers.filter((p) => p.available);
  const hasUnavailableOnly =
    providers.length > 0 && availableProviders.length === 0;
  const showProviderPicker = providers.length > 1 || hasUnavailableOnly;
  const effectiveSelectedProvider = availableProviders.some(
    (p) => p.id === selectedProvider,
  )
    ? selectedProvider
    : (availableProviders[0]?.id ?? "");

  const schemaQuery = useQuery({
    ...api.plugins.schema(
      selectedPluginOption?.plugin.name ?? "",
      selectedPluginOption?.componentType.id ?? "",
      effectiveSelectedProvider || undefined,
    ),
    enabled: selectedPluginOption !== null,
  });

  const instancesByName = useMemo(() => {
    const map = new Map<string, api.Instance>();
    for (const inst of existingInstances) {
      map.set(inst.name, inst);
    }
    return map;
  }, [existingInstances]);

  const siblingOutputs = useMemo(
    () => collectSiblingOutputs(existingComponents, instancesByName, plugins),
    [existingComponents, instancesByName, plugins],
  );

  const schemaInitKey = selectedPluginOption
    ? `${selectedPluginOption.key}:${effectiveSelectedProvider}`
    : null;

  useEffect(() => {
    if (!schemaInitKey || !schemaQuery.data) return;
    if (initializedSchemaKeyRef.current === schemaInitKey) return;
    initializedSchemaKeyRef.current = schemaInitKey;
    setPluginSettings(
      schemaForm.getDefaultValues({ schema: schemaQuery.data }),
    );
    setSchemaErrors({});
  }, [schemaInitKey, schemaQuery.data]);

  const selectType = (key: string) => {
    setSelectedKey(key);
    setSelectedProvider("");
    initializedSchemaKeyRef.current = null;
    setPluginSettings({});
    setSchemaErrors({});
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanDisplayName = displayName.trim();
    const cleanSlug = componentSlug.trim().toLowerCase();
    if (!cleanDisplayName && !cleanSlug) {
      setNameError("Name is required");
      return;
    }
    const slugValidationError = slug.validate({
      value: cleanSlug,
      kind: "component",
      existing: existingComponentSlugs,
    });
    if (slugValidationError) {
      setSlugError(slugValidationError);
      slugInputRef.current?.focus();
      return;
    }
    setNameError(null);
    setSlugError(null);

    if (selectedPluginOption) {
      if (hasUnavailableOnly) {
        toast.error(
          "No available provider is configured on this cluster for this component type",
        );
        return;
      }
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
      const chosenProvider =
        showProviderPicker && effectiveSelectedProvider.trim().length > 0
          ? effectiveSelectedProvider.trim()
          : undefined;
      try {
        if (canStage) {
          await stageChange.mutateAsync({
            project,
            env,
            kind: "component",
            name: cleanSlug,
            operation: "create",
            patch: {
              name: cleanSlug,
              ...(cleanDisplayName ? { displayName: cleanDisplayName } : {}),
              ...(createPosition ? { position: createPosition } : {}),
              plugin: selectedPluginOption.plugin.name,
              componentType: selectedPluginOption.componentType.id,
              ...(chosenProvider !== undefined
                ? { provider: chosenProvider }
                : {}),
              schemaVersion: selectedPluginOption.componentType.schemaVersion,
              settings: pluginSettings,
            },
          });
          toast.success(`Staged ${cleanSlug} — deploy to apply`);
        } else {
          await createComponent.mutateAsync({
            project,
            name: cleanSlug,
            displayName: cleanDisplayName || undefined,
            position: createPosition,
            plugin: selectedPluginOption.plugin.name,
            componentType: selectedPluginOption.componentType.id,
            ...(chosenProvider !== undefined
              ? { provider: chosenProvider }
              : {}),
            schemaVersion: selectedPluginOption.componentType.schemaVersion,
            settings: pluginSettings,
          });
          toast.success("Component created");
        }
        onCreated();
      } catch (err) {
        if (slug.isConflictError(err)) {
          slugEditedRef.current = true;
          setSlugError(
            `Slug "${cleanSlug}" is already in use — modify the slug to continue`,
          );
          slugInputRef.current?.focus();
          return;
        }
        toast.error(
          err instanceof Error ? err.message : "Failed to create component",
        );
      }
      return;
    }

    const parsedPort = Number.parseInt(port, 10);
    const parsedReplicas = Number.parseInt(replicas, 10);
    if (!repo.trim() || !image.trim() || Number.isNaN(parsedPort)) {
      toast.error("GitHub repo, image, and port are required");
      return;
    }
    try {
      const resolvedReplicas = Number.isNaN(parsedReplicas)
        ? 1
        : parsedReplicas;
      const resolvedHealthCheck = healthPath.trim()
        ? { path: healthPath.trim() }
        : undefined;
      const resolvedSource: api.Source = {
        type: "github",
        config: {
          repo: repo.trim(),
          image: image.trim(),
          tag: tag.trim() || "latest",
          pullSecret,
        },
      };

      if (canStage) {
        await stageChange.mutateAsync({
          project,
          env,
          kind: "component",
          name: cleanSlug,
          operation: "create",
          patch: {
            name: cleanSlug,
            ...(cleanDisplayName ? { displayName: cleanDisplayName } : {}),
            ...(createPosition ? { position: createPosition } : {}),
            port: parsedPort,
            replicas: resolvedReplicas,
            ...(resolvedHealthCheck
              ? { healthCheck: resolvedHealthCheck }
              : {}),
            source: resolvedSource,
          },
        });
        toast.success(`Staged ${cleanSlug} — deploy to apply`);
      } else {
        await createComponent.mutateAsync({
          project,
          name: cleanSlug,
          displayName: cleanDisplayName || undefined,
          position: createPosition,
          port: parsedPort,
          replicas: resolvedReplicas,
          healthCheck: resolvedHealthCheck,
          source: resolvedSource,
        });
        toast.success("Component created");
      }
      onCreated();
    } catch (err) {
      if (slug.isConflictError(err)) {
        slugEditedRef.current = true;
        setSlugError(
          `Slug "${cleanSlug}" is already in use — modify the slug to continue`,
        );
        slugInputRef.current?.focus();
        return;
      }
      toast.error(
        err instanceof Error ? err.message : "Failed to create component",
      );
    }
  };

  const customizeItems = useMemo<CustomizeVisibilityItem[]>(
    () =>
      pluginTypeOptions.map((opt) => ({
        key: opt.key,
        label: opt.componentType.displayName || opt.componentType.id,
        subtitle: `${opt.plugin.name}/${opt.componentType.id}`,
        hidden: prefs.isComponentTypeHidden(
          opt.plugin.name,
          opt.componentType.id,
        ),
        onToggle: () =>
          prefs.toggleComponentType(opt.plugin.name, opt.componentType.id),
      })),
    [pluginTypeOptions, prefs],
  );

  const tabs: DrawerTab[] = [
    {
      id: "create",
      label: "New component",
      content: (
        <ScrollArea className="h-full -mr-6">
          <form
            id="create-component-form"
            onSubmit={handleCreate}
            className="space-y-4 px-5 pt-4 pr-11 pb-6"
          >
            {pluginTypeOptions.length > 0 && (
              <div className="space-y-2" data-testid="component-type-picker">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground/85">
                    Component type
                  </span>
                  <div className="flex items-center gap-1.5">
                    {hiddenPluginTypeCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowHiddenTypes((v) => !v)}
                        data-testid="component-type-show-hidden"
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
                      title="Component types"
                      items={customizeItems}
                      hiddenCount={hiddenPluginTypeCount}
                      onReset={prefs.resetComponentTypes}
                      testId="component-type-customize"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => selectType(LEGACY_APP_KEY)}
                    data-testid="component-type-option-app"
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
                    const isHidden = prefs.isComponentTypeHidden(
                      opt.plugin.name,
                      opt.componentType.id,
                    );
                    const isSelected = selectedKey === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => selectType(opt.key)}
                        data-testid={`component-type-option-${opt.plugin.name}-${opt.componentType.id}`}
                        className={cn(
                          "flex flex-col items-start rounded-lg border p-2.5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
                          isSelected
                            ? "border-primary bg-primary/[0.06]"
                            : "border-border hover:border-border-strong hover:bg-muted/40",
                          isHidden && "opacity-65",
                        )}
                      >
                        <div className="flex w-full items-center justify-between gap-1.5">
                          <span className="truncate text-xs font-semibold text-foreground">
                            {opt.componentType.displayName ||
                              opt.componentType.id}
                          </span>
                          <MonoChip
                            tone="muted"
                            className="shrink-0 text-[10px]"
                          >
                            {opt.plugin.name}
                          </MonoChip>
                        </div>
                        {opt.componentType.description && (
                          <span className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                            {opt.componentType.description}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
                <Separator />
              </div>
            )}

            <Field data-invalid={Boolean(nameError)}>
              <FieldLabel>Name</FieldLabel>
              <Input
                inputSize="sm"
                value={displayName}
                onChange={(e) => {
                  const next = e.target.value;
                  setDisplayName(next);
                  if (!slugEditedRef.current) {
                    setComponentSlug(
                      slug.derive({ name: next, kind: "component" }),
                    );
                  }
                  if (nameError) setNameError(null);
                  if (slugError) setSlugError(null);
                }}
                placeholder={
                  selectedPluginOption
                    ? selectedPluginOption.componentType.displayName ||
                      selectedPluginOption.componentType.id
                    : "API"
                }
                autoFocus
                data-testid="component-name-input"
                aria-invalid={Boolean(nameError)}
              />
              {nameError && <FieldError>{nameError}</FieldError>}
            </Field>
            <Field data-invalid={Boolean(visibleSlugError)}>
              <FieldLabel>Slug</FieldLabel>
              <Input
                ref={slugInputRef}
                inputSize="sm"
                value={componentSlug}
                onChange={(e) => {
                  const next = e.target.value;
                  slugEditedRef.current = next.trim().length > 0;
                  setComponentSlug(next);
                  if (slugError) setSlugError(null);
                }}
                placeholder={
                  selectedPluginOption
                    ? selectedPluginOption.componentType.id
                    : "api"
                }
                className="font-mono"
                data-testid="component-slug-input"
                aria-invalid={Boolean(visibleSlugError)}
              />
              {visibleSlugError && <FieldError>{visibleSlugError}</FieldError>}
            </Field>
            <Separator />

            {selectedPluginOption ? (
              <div
                className="space-y-3"
                data-testid="plugin-component-schema-section"
              >
                {showProviderPicker && (
                  <Field data-testid="component-provider-picker">
                    <FieldLabel>Provider</FieldLabel>
                    <div className="space-y-1.5">
                      {providers.map((prov) => {
                        const isSelected =
                          effectiveSelectedProvider === prov.id;
                        return (
                          <button
                            key={prov.id}
                            type="button"
                            disabled={!prov.available}
                            onClick={() => {
                              if (prov.available) {
                                setSelectedProvider(prov.id);
                              }
                            }}
                            data-testid={`component-provider-option-${prov.id}`}
                            className={cn(
                              "flex w-full items-start justify-between gap-2 rounded-md border px-3 py-2 text-left text-xs transition-colors",
                              !prov.available
                                ? "cursor-not-allowed border-border/60 bg-muted/25 opacity-65"
                                : isSelected
                                  ? "border-primary bg-primary/[0.06]"
                                  : "border-border bg-surface hover:border-border-strong",
                            )}
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-foreground">
                                  {prov.displayName || prov.id}
                                </span>
                                <span className="font-mono text-[11px] text-muted-foreground">
                                  {prov.id}
                                </span>
                                {prov.runtime && (
                                  <MonoChip tone="muted">
                                    {prov.runtime}
                                  </MonoChip>
                                )}
                              </div>
                              {prov.description && (
                                <p className="text-[11px] text-muted-foreground">
                                  {prov.description}
                                </p>
                              )}
                              {!prov.available && prov.unavailableReason && (
                                <p
                                  className="text-[11px] text-severity-warning-text"
                                  data-testid={`component-provider-hint-${prov.id}`}
                                >
                                  {prov.unavailableReason}
                                </p>
                              )}
                            </div>
                            {!prov.available && (
                              <MonoChip tone="warning" className="shrink-0">
                                Unavailable
                              </MonoChip>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </Field>
                )}

                {schemaQuery.isPending ? (
                  <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                    <Spinner className="size-3.5" />
                    <span>Loading settings schema...</span>
                  </div>
                ) : schemaQuery.isError ? (
                  <ErrorState
                    compact
                    title="Failed to load schema"
                    message={
                      schemaQuery.error instanceof Error
                        ? schemaQuery.error.message
                        : "Unable to load settings schema for this component type."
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
                      scope="component"
                      mode="create"
                      showSubmit={false}
                    />
                  </>
                ) : null}
              </div>
            ) : (
              <>
                <Field>
                  <FieldLabel>GitHub repository</FieldLabel>
                  <Input
                    inputSize="sm"
                    value={repo}
                    onChange={(e) => setRepo(e.target.value)}
                    placeholder="owner/repo"
                    className="font-mono"
                    data-testid="component-repo-input"
                  />
                </Field>
                <div className="grid grid-cols-3 gap-3">
                  <Field className="col-span-2">
                    <FieldLabel>Container image (no tag)</FieldLabel>
                    <Input
                      inputSize="sm"
                      value={image}
                      onChange={(e) => setImage(e.target.value)}
                      placeholder="ghcr.io/owner/app"
                      className="font-mono"
                      data-testid="component-image-input"
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Tag</FieldLabel>
                    <Input
                      inputSize="sm"
                      value={tag}
                      onChange={(e) => setTag(e.target.value)}
                      placeholder="latest"
                      className="font-mono"
                      data-testid="component-tag-input"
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
                    <FieldLabel>Port</FieldLabel>
                    <Input
                      inputSize="sm"
                      type="number"
                      value={port}
                      onChange={(e) => setPort(e.target.value)}
                      className="font-mono"
                      data-testid="component-port-input"
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Replicas</FieldLabel>
                    <Input
                      inputSize="sm"
                      type="number"
                      min={0}
                      value={replicas}
                      onChange={(e) => setReplicas(e.target.value)}
                      className="font-mono"
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Health path</FieldLabel>
                    <Input
                      inputSize="sm"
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

  const isCreating = createComponent.isPending || stageChange.isPending;
  const disableSubmit =
    isCreating ||
    Boolean(liveSlugConflict) ||
    (selectedPluginOption !== null &&
      (schemaQuery.isPending || schemaQuery.isError || hasUnavailableOnly));

  return (
    <ComponentDrawerShell
      name={
        selectedPluginOption
          ? `New ${selectedPluginOption.componentType.displayName || selectedPluginOption.componentType.id}`
          : "New component"
      }
      icon={
        <ComponentIcon
          image={image}
          name={selectedPluginOption?.componentType.id}
        />
      }
      tabs={tabs}
      onClose={onClose}
      footer={
        <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
          <Button variant="ghost" size="sm" onPress={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="create-component-form"
            size="sm"
            isDisabled={disableSubmit}
            data-testid="component-create-submit"
          >
            {isCreating && <Spinner className="size-3.5" />}
            Create component
          </Button>
        </div>
      }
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
                key={`${component.name}-${stagedVersionKey}`}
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

// ─── Overview Tab ───────────────────────────────────────────────────

function OverviewTab({
  project,
  env,
  componentName,
  component,
  instance,
}: {
  project: string;
  env: string;
  componentName: string;
  component?: api.Component;
  instance?: api.Instance;
}) {
  const readyCond = instance?.status.conditions?.find(
    (c) => c.type === "Ready",
  );
  const sourceConfig = component?.spec.source?.config;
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
      ? instance.spec.release.config?.digest
          ?.replace(/^sha256:/, "")
          .slice(0, 7)
      : null;
  const trackTag =
    instance?.spec.release?.config?.tag || sourceConfig?.tag || "latest";

  return (
    <div className="flex flex-col h-full">
      {readyCond && readyCond.status !== "True" && readyCond.message && (
        <p className="border-b border-border px-5 py-2 text-xs text-muted-foreground shrink-0">
          {readyCond.message}
        </p>
      )}

      {/* Single compact inline metadata bar — zero boilerplate labels or empty grid cells */}
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 border-b border-border px-5 py-2.5 text-[12px] shrink-0">
        {instance?.status.url && host && (
          <a
            href={instance.status.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-mono font-medium text-foreground hover:text-primary transition-colors"
          >
            <span>{host}</span>
            <ArrowUpRight
              className="size-3 text-muted-foreground/65"
              weight="regular"
            />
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
            <CopyButton
              value={runningImage}
              title="Copy image reference"
              className="size-5"
            />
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
          component={componentName}
          compact
          flush
        />
      </div>
    </div>
  );
}

// ─── Legacy App Settings Tab ────────────────────────────────────────

function pullSecretEquals(
  a?: api.PullSecretRef,
  b?: api.PullSecretRef,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.name === b.name && (a.scope ?? "Project") === (b.scope ?? "Project");
}

function envVarsEqual(
  a: readonly api.EnvVar[],
  b: readonly api.EnvVar[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right) return false;
    if (left.name !== right.name || left.value !== right.value) return false;
    const lc = left.valueFrom?.componentRef;
    const rc = right.valueFrom?.componentRef;
    if (
      Boolean(lc) !== Boolean(rc) ||
      (lc && rc && (lc.name !== rc.name || lc.output !== rc.output))
    ) {
      return false;
    }
    const ls = left.valueFrom?.secretRef;
    const rs = right.valueFrom?.secretRef;
    if (
      Boolean(ls) !== Boolean(rs) ||
      (ls &&
        rs &&
        ((ls.name ?? "") !== (rs.name ?? "") ||
          ls.key !== rs.key ||
          (ls.scope ?? "") !== (rs.scope ?? "") ||
          (ls.store ?? "") !== (rs.store ?? "")))
    ) {
      return false;
    }
  }
  return true;
}

function SettingsTab({
  project,
  env,
  component,
  instance,
  otherComponents,
  isStagedNew = false,
  stagedInstanceKey = "",
  onDeleted,
}: {
  project: string;
  env: string;
  component: api.Component;
  instance?: api.Instance;
  otherComponents: api.Component[];
  isStagedNew?: boolean;
  stagedInstanceKey?: string;
  onDeleted: () => void;
}) {
  const { data: registries = [] } = useQuery(api.registries.available(project));
  const can = useCan(project, env);
  const envSecretsQuery = useQuery({
    ...api.secrets.list(project, env),
    enabled: Boolean(project && env && can("secrets.list")),
  });
  const projSecretsQuery = useQuery({
    ...api.secrets.listProject(project),
    enabled: Boolean(project && can("project.secrets.list")),
  });
  const sharedSecretsQuery = useQuery({
    ...api.secrets.listShared(project, env),
    enabled: Boolean(project && env && can("secrets.list")),
  });
  const availableSecretKeys = useMemo(() => {
    const out: Array<{
      id: string;
      key: string;
      scope: "env" | "project" | "store";
      store?: string;
      pinStore?: boolean;
    }> = [];
    const seenNonStore = new Set<string>();
    for (const s of envSecretsQuery.data ?? []) {
      seenNonStore.add(s.key);
      out.push({ id: `env:${s.key}`, key: s.key, scope: "env" });
    }
    for (const s of projSecretsQuery.data ?? []) {
      if (seenNonStore.has(s.key)) continue;
      seenNonStore.add(s.key);
      out.push({ id: `project:${s.key}`, key: s.key, scope: "project" });
    }
    const sharedCounts = new Map<string, number>();
    for (const s of sharedSecretsQuery.data ?? []) {
      sharedCounts.set(s.key, (sharedCounts.get(s.key) ?? 0) + 1);
    }
    for (const s of sharedSecretsQuery.data ?? []) {
      if (seenNonStore.has(s.key)) continue;
      const multi = (sharedCounts.get(s.key) ?? 0) > 1;
      out.push({
        id: `store:${s.store}:${s.key}`,
        key: s.key,
        scope: "store",
        store: s.store,
        pinStore: multi,
      });
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }, [envSecretsQuery.data, projSecretsQuery.data, sharedSecretsQuery.data]);
  const updateComponent = useMutation(api.components.update);
  const deleteComponent = useMutation(api.components.remove);
  const stageChange = useMutation(api.changesets.stage);
  const canEditComponent = can("components.update");
  const canStage = Boolean(env) && can("changesets.write");

  const sourceConfig = component.spec.source?.config;

  const serverDisplayName = component.spec.displayName ?? "";
  const serverRepo = sourceConfig?.repo ?? "";
  const serverImage = sourceConfig?.image ?? "";
  const serverTag = sourceConfig?.tag ?? "latest";
  const serverPullSecret = sourceConfig?.pullSecret;
  const serverPort = String(component.spec.port ?? 8080);
  const serverReplicas = String(component.spec.replicas ?? 1);
  const serverHealthPath = component.spec.healthCheck?.path ?? "";
  const serverCpu = component.spec.resources?.cpu ?? "";
  const serverMemory = component.spec.resources?.memory ?? "";
  const serverEnv = component.spec.env ?? [];

  // Component default fields
  const [displayName, setDisplayName] = useState(serverDisplayName);
  const [repo, setRepo] = useState(serverRepo);
  const [image, setImage] = useState(serverImage);
  const [tag, setTag] = useState(serverTag);
  const [pullSecret, setPullSecret] = useState(serverPullSecret);
  const [port, setPort] = useState(serverPort);
  const [replicas, setReplicas] = useState(serverReplicas);
  const [healthPath, setHealthPath] = useState(serverHealthPath);
  const [cpu, setCpu] = useState(serverCpu);
  const [memory, setMemory] = useState(serverMemory);
  const [compEnv, setCompEnv] = useState<api.EnvVar[]>(serverEnv);

  const isDirty =
    displayName.trim() !== serverDisplayName.trim() ||
    repo.trim() !== serverRepo.trim() ||
    image.trim() !== serverImage.trim() ||
    (tag.trim() || "latest") !== (serverTag.trim() || "latest") ||
    !pullSecretEquals(pullSecret, serverPullSecret) ||
    port.trim() !== serverPort ||
    replicas.trim() !== serverReplicas ||
    healthPath.trim() !== serverHealthPath.trim() ||
    cpu.trim() !== serverCpu.trim() ||
    memory.trim() !== serverMemory.trim() ||
    !envVarsEqual(compEnv, serverEnv);

  const resetComponent = () => {
    setDisplayName(serverDisplayName);
    setRepo(serverRepo);
    setImage(serverImage);
    setTag(serverTag);
    setPullSecret(serverPullSecret);
    setPort(serverPort);
    setReplicas(serverReplicas);
    setHealthPath(serverHealthPath);
    setCpu(serverCpu);
    setMemory(serverMemory);
    setCompEnv(serverEnv);
  };

  const saveComponent = async () => {
    const parsedPort = Number.parseInt(port, 10);
    const parsedReplicas = Number.parseInt(replicas, 10);
    const hasResources = Boolean(cpu.trim() || memory.trim());
    const resolvedPort = Number.isNaN(parsedPort)
      ? component.spec.port
      : parsedPort;
    const resolvedReplicas = Number.isNaN(parsedReplicas) ? 1 : parsedReplicas;
    const resolvedHealthCheck = healthPath.trim()
      ? { path: healthPath.trim() }
      : undefined;
    const resolvedResources = hasResources
      ? {
          cpu: cpu.trim() || undefined,
          memory: memory.trim() || undefined,
        }
      : undefined;
    const resolvedSource: api.Source = {
      ...component.spec.source,
      type: "github",
      config: {
        repo: repo.trim(),
        image: image.trim(),
        tag: tag.trim() || "latest",
        pullSecret,
      },
    };

    try {
      if (canStage) {
        await stageChange.mutateAsync({
          project,
          env,
          kind: "component",
          name: component.name,
          operation: "update",
          patch: {
            displayName: displayName.trim(),
            ...(resolvedPort !== undefined ? { port: resolvedPort } : {}),
            replicas: resolvedReplicas,
            ...(resolvedHealthCheck
              ? { healthCheck: resolvedHealthCheck }
              : {}),
            clearHealthCheck: !healthPath.trim(),
            ...(resolvedResources ? { resources: resolvedResources } : {}),
            clearResources: !hasResources,
            source: resolvedSource,
            env: compEnv,
          },
        });
        toast.success(`Staged changes for ${component.name}`);
      } else {
        await updateComponent.mutateAsync({
          project,
          component: component.name,
          displayName: displayName.trim(),
          port: resolvedPort,
          replicas: resolvedReplicas,
          healthCheck: resolvedHealthCheck,
          clearHealthCheck: !healthPath.trim(),
          resources: resolvedResources,
          clearResources: !hasResources,
          source: resolvedSource,
          env: compEnv,
        });
        toast.success("Component settings saved");
      }
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Failed to save component settings",
      );
    }
  };

  const isSaving = updateComponent.isPending || stageChange.isPending;

  return (
    <ScrollArea className="h-full -mr-5">
      <div className="space-y-4 pr-5 pb-6">
        <SectionCard>
          <SectionCardHeader
            title="Component configuration"
            description="Project-wide defaults shared across environments."
          />

          <SectionCardContent className="divide-y divide-border/70 p-0">
            {/* Source & Container */}
            <div className="space-y-3 p-5">
              <p className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
                Source
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field>
                  <FieldLabel>Name</FieldLabel>
                  <Input
                    inputSize="sm"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    disabled={!canEditComponent}
                    placeholder={component.name}
                  />
                </Field>
                <Field>
                  <FieldLabel>Slug</FieldLabel>
                  <div className="flex items-center gap-1.5">
                    <Input
                      inputSize="sm"
                      value={component.name}
                      readOnly
                      className="font-mono text-muted-foreground"
                    />
                    <CopyButton
                      value={component.name}
                      variant="outline"
                      size="icon-xs"
                      className="size-8 shrink-0"
                      title="Copy component slug"
                    />
                  </div>
                </Field>
              </div>
              <Field>
                <FieldLabel>GitHub repository</FieldLabel>
                <Input
                  inputSize="sm"
                  value={repo}
                  onChange={(e) => setRepo(e.target.value)}
                  disabled={!canEditComponent}
                  className="font-mono"
                />
              </Field>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                <Field
                  className={
                    registries.length > 0 ? "sm:col-span-6" : "sm:col-span-9"
                  }
                >
                  <FieldLabel>Container image</FieldLabel>
                  <Input
                    inputSize="sm"
                    value={image}
                    onChange={(e) => setImage(e.target.value)}
                    disabled={!canEditComponent}
                    className="font-mono"
                  />
                </Field>
                <Field
                  className={
                    registries.length > 0 ? "sm:col-span-2" : "sm:col-span-3"
                  }
                >
                  <FieldLabel>Default tag</FieldLabel>
                  <Input
                    inputSize="sm"
                    value={tag}
                    onChange={(e) => setTag(e.target.value)}
                    disabled={!canEditComponent}
                    className="font-mono"
                  />
                </Field>
                <PullSecretSelect
                  project={project}
                  value={pullSecret}
                  onChange={setPullSecret}
                  compact
                  disabled={!canEditComponent}
                  className="sm:col-span-4"
                />
              </div>
            </div>

            {/* Runtime & Scaling */}
            <div className="space-y-3 p-5">
              <p className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
                Runtime &amp; scaling
              </p>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                <Field>
                  <FieldLabel>Port</FieldLabel>
                  <Input
                    inputSize="sm"
                    type="number"
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                    disabled={!canEditComponent}
                    className="font-mono"
                  />
                </Field>
                <Field>
                  <FieldLabel>Replicas</FieldLabel>
                  <Input
                    inputSize="sm"
                    type="number"
                    min={0}
                    value={replicas}
                    onChange={(e) => setReplicas(e.target.value)}
                    disabled={!canEditComponent}
                    className="font-mono"
                  />
                </Field>
                <Field>
                  <FieldLabel>Health path</FieldLabel>
                  <Input
                    inputSize="sm"
                    value={healthPath}
                    onChange={(e) => setHealthPath(e.target.value)}
                    disabled={!canEditComponent}
                    placeholder="/healthz"
                    className="font-mono"
                  />
                </Field>
                <Field>
                  <FieldLabel>CPU</FieldLabel>
                  <Input
                    inputSize="sm"
                    value={cpu}
                    onChange={(e) => setCpu(e.target.value)}
                    disabled={!canEditComponent}
                    className="font-mono"
                    placeholder="250m"
                  />
                </Field>
                <Field>
                  <FieldLabel>Memory</FieldLabel>
                  <Input
                    inputSize="sm"
                    value={memory}
                    onChange={(e) => setMemory(e.target.value)}
                    disabled={!canEditComponent}
                    className="font-mono"
                    placeholder="256Mi"
                  />
                </Field>
              </div>
            </div>

            {/* Environment Variables */}
            <div className="p-5">
              <EnvVarEditor
                vars={compEnv}
                onChange={setCompEnv}
                otherComponents={otherComponents}
                availableSecretKeys={availableSecretKeys}
                readOnly={!canEditComponent}
              />
            </div>
          </SectionCardContent>

          {canEditComponent && (
            <SectionCardFooter>
              <div className="text-xs text-muted-foreground">
                {isDirty ? (
                  <span className="inline-flex items-center gap-1.5 text-foreground/85">
                    <span className="size-1.5 rounded-full bg-primary" />
                    Unsaved changes
                  </span>
                ) : (
                  <span>Up to date</span>
                )}
              </div>
              <div className="flex items-center gap-2">
                {isDirty && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    isDisabled={isSaving}
                    onPress={resetComponent}
                  >
                    Discard
                  </Button>
                )}
                <Button
                  size="sm"
                  variant={isDirty ? "default" : "outline"}
                  isDisabled={isSaving}
                  onPress={saveComponent}
                  data-testid="component-settings-save"
                >
                  {isSaving && <Spinner className="size-3.5" />}
                  Save changes
                </Button>
              </div>
            </SectionCardFooter>
          )}
        </SectionCard>

        {instance && (
          <InstanceOverridesSection
            key={`${env}-${instance.name}-${instance.status.observedGeneration ?? 0}-${stagedInstanceKey}`}
            project={project}
            env={env}
            component={component}
            instance={instance}
          />
        )}

        {instance && (
          <InstanceSecretsSection
            project={project}
            env={env}
            instanceName={instance.name}
          />
        )}

        {can("components.delete") && (
          <DangerZone
            title="Delete component"
            description="Removes this Component and its Instances across all environments."
            action="Delete component"
            disabled={deleteComponent.isPending || stageChange.isPending}
            onAction={async () => {
              if (canStage) {
                await stageChange.mutateAsync({
                  project,
                  env,
                  kind: "component",
                  name: component.name,
                  operation: "delete",
                });
                toast.success(
                  isStagedNew
                    ? `Discarded ${component.name}`
                    : `Staged deletion of ${component.name}`,
                );
              } else {
                await deleteComponent.mutateAsync({
                  project,
                  component: component.name,
                });
              }
              onDeleted();
            }}
            confirmTitle="Delete component?"
            confirmDescription={
              canStage
                ? isStagedNew
                  ? `This will discard the staged creation of ${component.name}.`
                  : `This will stage ${component.name} for deletion when the changeset is deployed.`
                : `This will permanently delete ${component.name} and all its running instances.`
            }
            confirmInput={component.name}
          />
        )}
      </div>
    </ScrollArea>
  );
}

function InstanceOverridesSection({
  project,
  env,
  component,
  instance,
}: {
  project: string;
  env: string;
  component: api.Component;
  instance: api.Instance;
}) {
  const updateInstance = useMutation(api.instances.update);
  const stageChange = useMutation(api.changesets.stage);
  const can = useCan(project, env);
  const canDeploy = can("instances.deploy");
  const canScale = can("instances.scale");
  const canUpdate = can("instances.update");
  const canStage = Boolean(env) && can("changesets.write");

  const serverDomainsText = (instance.spec.domains ?? []).join("\n");
  const serverReplicas =
    instance.spec.replicas !== undefined ? String(instance.spec.replicas) : "";
  const serverReleaseType: api.ReleaseType =
    instance.spec.release?.type ?? "track";
  const serverReleaseTag = instance.spec.release?.config?.tag ?? "";
  const serverReleaseDigest = instance.spec.release?.config?.digest ?? "";

  const [domainsText, setDomainsText] = useState(serverDomainsText);
  const [overrideReplicas, setOverrideReplicas] = useState(serverReplicas);
  const [releaseType, setReleaseType] =
    useState<api.ReleaseType>(serverReleaseType);
  const [releaseTag, setReleaseTag] = useState(serverReleaseTag);
  const [releaseDigest, setReleaseDigest] = useState(serverReleaseDigest);

  const isDirty =
    domainsText.trim() !== serverDomainsText.trim() ||
    overrideReplicas.trim() !== serverReplicas ||
    releaseType !== serverReleaseType ||
    (releaseType === "track" &&
      releaseTag.trim() !== serverReleaseTag.trim()) ||
    (releaseType === "pin" &&
      releaseDigest.trim() !== serverReleaseDigest.trim());

  const resetInstance = () => {
    setDomainsText(serverDomainsText);
    setOverrideReplicas(serverReplicas);
    setReleaseType(serverReleaseType);
    setReleaseTag(serverReleaseTag);
    setReleaseDigest(serverReleaseDigest);
  };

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

    const resolvedReplicas =
      canScale && parsedReplicas !== undefined && !Number.isNaN(parsedReplicas)
        ? parsedReplicas
        : undefined;
    const resolvedClearReplicas = canScale && trimmedReplicas === "";

    try {
      // Editors/Admins with changesets.write stage instance config changes;
      // Deployers without changesets.write apply scale/release immediately.
      if (canStage) {
        await stageChange.mutateAsync({
          project,
          env,
          kind: "instance",
          name: component.name,
          operation: "update",
          patch: {
            ...(canDeploy ? { release } : {}),
            ...(canUpdate ? { domains } : {}),
            ...(resolvedReplicas !== undefined
              ? { replicas: resolvedReplicas }
              : {}),
            ...(resolvedClearReplicas ? { clearReplicas: true } : {}),
          },
        });
        toast.success(`Staged changes for ${component.name}`);
      } else {
        await updateInstance.mutateAsync({
          project,
          env,
          component: component.name,
          release: canDeploy ? release : undefined,
          domains: canUpdate ? domains : undefined,
          replicas: resolvedReplicas,
          clearReplicas: resolvedClearReplicas,
        });
        toast.success("Environment overrides saved");
      }
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Failed to save environment overrides",
      );
    }
  };

  const isSaving = updateInstance.isPending || stageChange.isPending;

  const canSaveAny = canDeploy || canScale || canUpdate;

  return (
    <SectionCard>
      <SectionCardHeader
        title={`Environment overrides (${env})`}
        description="Override release strategy, replicas, or custom domains for this environment."
      />
      <SectionCardContent className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Field>
            <FieldLabel>Release mode</FieldLabel>
            <Select
              selectSize="sm"
              value={releaseType}
              onChange={(e) =>
                setReleaseType(e.target.value === "pin" ? "pin" : "track")
              }
              disabled={!canDeploy}
            >
              <option value="track">Track tag</option>
              <option value="pin">Pin digest</option>
            </Select>
          </Field>
          {releaseType === "track" ? (
            <Field className="sm:col-span-2">
              <FieldLabel>Tag override (optional)</FieldLabel>
              <Input
                inputSize="sm"
                value={releaseTag}
                onChange={(e) => setReleaseTag(e.target.value)}
                disabled={!canDeploy}
                placeholder="Inherits Component tag"
                className="font-mono"
              />
            </Field>
          ) : (
            <Field className="sm:col-span-2">
              <FieldLabel>Pinned digest</FieldLabel>
              <Input
                inputSize="sm"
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
          <FieldLabel>Replicas override (leave blank to inherit)</FieldLabel>
          <Input
            inputSize="sm"
            type="number"
            min={0}
            value={overrideReplicas}
            onChange={(e) => setOverrideReplicas(e.target.value)}
            disabled={!canScale}
            placeholder={String(component.spec.replicas ?? 1)}
            className="font-mono"
          />
        </Field>
        <Field>
          <FieldLabel>Domains (one per line)</FieldLabel>
          <Textarea
            value={domainsText}
            onChange={(e) => setDomainsText(e.target.value)}
            disabled={!canUpdate}
            rows={3}
            placeholder="api.example.com"
            className="font-mono text-xs"
          />
        </Field>
      </SectionCardContent>
      {canSaveAny && (
        <SectionCardFooter>
          <div className="text-xs text-muted-foreground">
            {isDirty ? (
              <span className="inline-flex items-center gap-1.5 text-foreground/85">
                <span className="size-1.5 rounded-full bg-primary" />
                Unsaved changes
              </span>
            ) : (
              <span>Up to date</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {isDirty && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                isDisabled={isSaving}
                onPress={resetInstance}
              >
                Discard
              </Button>
            )}
            <Button
              size="sm"
              isDisabled={!isDirty || isSaving}
              onPress={saveInstance}
              data-testid="instance-settings-save"
            >
              {isSaving && <Spinner className="size-3.5" />}
              Save environment overrides
            </Button>
          </div>
        </SectionCardFooter>
      )}
    </SectionCard>
  );
}

// ─── Inline EnvVar Editor (plain / componentRef / secretRef) ────────

function EnvVarEditor({
  vars,
  onChange,
  otherComponents,
  availableSecretKeys = [],
  readOnly = false,
}: {
  vars: api.EnvVar[];
  onChange: (next: api.EnvVar[]) => void;
  otherComponents: api.Component[];
  availableSecretKeys?: readonly {
    id: string;
    key: string;
    scope: "env" | "project" | "store";
    store?: string;
    pinStore?: boolean;
  }[];
  readOnly?: boolean;
}) {
  const keyInputRef = useRef<HTMLInputElement>(null);
  const [newName, setNewName] = useState("");
  const [kind, setKind] = useState<"value" | "componentRef" | "secretRef">(
    "value",
  );
  const [newValue, setNewValue] = useState("");
  const [refComponent, setRefComponent] = useState(
    otherComponents[0]?.name ?? "",
  );
  const [refOutput, setRefOutput] =
    useState<api.ComponentOutput>("internalUrl");
  const [secretChoiceId, setSecretChoiceId] = useState("");

  const addVar = () => {
    const cleanName = newName.trim();
    if (!cleanName) return;
    let entry: api.EnvVar;
    if (kind === "componentRef") {
      if (!refComponent) return;
      entry = {
        name: cleanName,
        valueFrom: { componentRef: { name: refComponent, output: refOutput } },
      };
    } else if (kind === "secretRef") {
      const picked = availableSecretKeys.find((s) => s.id === secretChoiceId);
      const cleanKey = picked ? picked.key : secretChoiceId.trim();
      if (!cleanKey) return;
      entry = {
        name: cleanName,
        valueFrom: {
          secretRef:
            picked?.pinStore && picked.store
              ? { key: cleanKey, scope: "store", store: picked.store }
              : { key: cleanKey },
        },
      };
    } else {
      entry = { name: cleanName, value: newValue };
    }
    const filtered = vars.filter((v) => v.name !== cleanName);
    onChange([...filtered, entry]);
    setNewName("");
    setNewValue("");
    setSecretChoiceId("");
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
      <p className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
        Environment variables
      </p>
      {vars.length > 0 && (
        <div className="divide-y divide-border/70 rounded-md border border-border text-xs">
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
                ) : v.valueFrom?.componentRef ? (
                  <MonoChip>
                    {v.valueFrom.componentRef.name}.
                    {v.valueFrom.componentRef.output}
                  </MonoChip>
                ) : v.valueFrom?.secretRef ? (
                  <MonoChip tone="muted">
                    {v.valueFrom.secretRef.name
                      ? `secret:${v.valueFrom.secretRef.name}/${v.valueFrom.secretRef.key}`
                      : v.valueFrom.secretRef.store
                        ? `secret:${v.valueFrom.secretRef.store}/${v.valueFrom.secretRef.key}`
                        : `secret:${v.valueFrom.secretRef.key}`}
                  </MonoChip>
                ) : (
                  ""
                )}
              </span>
              {!readOnly && (
                <button
                  type="button"
                  aria-label={`Remove ${v.name}`}
                  className="cursor-pointer rounded p-0.5 text-muted-foreground hover:text-destructive transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
                  onClick={() =>
                    onChange(vars.filter((x) => x.name !== v.name))
                  }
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
            inputSize="sm"
            className="col-span-4 font-mono"
            placeholder="KEY"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={handleEnter}
          />
          <Select
            selectSize="sm"
            wrapperClassName="col-span-3"
            value={kind}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "value" || v === "componentRef" || v === "secretRef") {
                setKind(v);
              }
            }}
          >
            <option value="value">Value</option>
            {otherComponents.length > 0 && (
              <option value="componentRef">Component ref</option>
            )}
            <option value="secretRef">Secret ref</option>
          </Select>

          {kind === "value" && (
            <Input
              inputSize="sm"
              className="col-span-4 font-mono"
              placeholder="value"
              value={newValue}
              onChange={(e) => setNewValue(e.target.value)}
              onKeyDown={handleEnter}
            />
          )}
          {kind === "componentRef" && (
            <div className="col-span-4 flex gap-1">
              <Select
                selectSize="sm"
                wrapperClassName="flex-1"
                value={refComponent}
                onChange={(e) => setRefComponent(e.target.value)}
              >
                {otherComponents.map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </Select>
              <Select
                selectSize="sm"
                wrapperClassName="w-auto min-w-24"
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
              </Select>
            </div>
          )}
          {kind === "secretRef" && (
            <div className="col-span-4 flex gap-1">
              {availableSecretKeys.length > 0 ? (
                <Select
                  selectSize="sm"
                  wrapperClassName="flex-1"
                  value={secretChoiceId}
                  onChange={(e) => {
                    const pickedId = e.target.value;
                    setSecretChoiceId(pickedId);
                    const picked = availableSecretKeys.find(
                      (s) => s.id === pickedId,
                    );
                    if (!newName.trim() && picked) {
                      setNewName(picked.key);
                    }
                  }}
                >
                  <option value="">Select secret key...</option>
                  {availableSecretKeys.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.key} (
                      {s.scope === "store" ? `shared: ${s.store}` : s.scope})
                    </option>
                  ))}
                </Select>
              ) : (
                <Input
                  inputSize="sm"
                  className="font-mono"
                  placeholder="SECRET_KEY"
                  value={secretChoiceId}
                  onChange={(e) => setSecretChoiceId(e.target.value)}
                  onKeyDown={handleEnter}
                />
              )}
            </div>
          )}
          <Button
            type="button"
            size="icon-sm"
            variant="outline"
            aria-label="Add environment variable"
            className="col-span-1 w-full"
            onPress={addVar}
          >
            <Plus className="size-3.5" weight="regular" />
          </Button>
        </div>
      )}
    </div>
  );
}
