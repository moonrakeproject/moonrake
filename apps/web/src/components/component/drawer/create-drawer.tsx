import {
  Button,
  ErrorState,
  Field,
  FieldLabel,
  Input,
  MonoChip,
  SchemaForm,
  ScrollArea,
  Separator,
  Spinner,
  schemaForm,
} from "@moonrake/ui";
import { Eye } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { changesetUtils } from "@/components/changeset";
import { PullSecretSelect } from "@/components/component/pull-secret-select";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { useUserPreferences } from "@/lib/preferences";
import { cn } from "@/lib/utils";
import { ComponentIcon } from "../node";
import {
  type CustomizeVisibilityItem,
  CustomizeVisibilityPopover,
} from "./customize-popover";
import { collectSiblingOutputs, VarRefInsertBar } from "./plugin-settings";
import { ComponentDrawerShell, type DrawerTab } from "./shell";

interface PluginComponentTypeOption {
  readonly key: string;
  readonly plugin: api.Plugin;
  readonly componentType: api.PluginComponentTypeSummary;
}

const LEGACY_APP_KEY = "__builtin__/app";

export interface CreateComponentDrawerProps {
  project: string;
  env: string;
  createPosition?: api.Position;
  onClose: () => void;
  onCreated: () => void;
}

export function CreateComponentDrawer({
  project,
  env,
  createPosition,
  onClose,
  onCreated,
}: CreateComponentDrawerProps) {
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
    const cleanName = name.trim().toLowerCase();
    if (!cleanName) {
      toast.error("Component name is required");
      return;
    }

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
            name: cleanName,
            operation: "create",
            patch: {
              name: cleanName,
              ...(displayName.trim()
                ? { displayName: displayName.trim() }
                : {}),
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
          toast.success(`Staged ${cleanName} — deploy to apply`);
        } else {
          await createComponent.mutateAsync({
            project,
            name: cleanName,
            displayName: displayName.trim() || undefined,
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
        toast.error(
          err instanceof Error ? err.message : "Failed to create component",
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
          name: cleanName,
          operation: "create",
          patch: {
            name: cleanName,
            ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
            ...(createPosition ? { position: createPosition } : {}),
            port: parsedPort,
            replicas: resolvedReplicas,
            ...(resolvedHealthCheck
              ? { healthCheck: resolvedHealthCheck }
              : {}),
            source: resolvedSource,
          },
        });
        toast.success(`Staged ${cleanName} — deploy to apply`);
      } else {
        await createComponent.mutateAsync({
          project,
          name: cleanName,
          displayName: displayName.trim() || undefined,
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

            <Field>
              <FieldLabel>Name (slug)</FieldLabel>
              <Input
                inputSize="sm"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={
                  selectedPluginOption
                    ? selectedPluginOption.componentType.id
                    : "api"
                }
                className="font-mono"
                autoFocus
                data-testid="component-name-input"
              />
            </Field>
            <Field>
              <FieldLabel>Display name</FieldLabel>
              <Input
                inputSize="sm"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Optional display name"
              />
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
