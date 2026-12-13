import {
  Button,
  CopyButton,
  DangerZone,
  ErrorState,
  Field,
  FieldLabel,
  Input,
  type JsonSchemaObject,
  JsonViewer,
  MonoChip,
  SchemaForm,
  ScrollArea,
  SectionCard,
  SectionCardContent,
  SectionCardHeader,
  Select,
  Spinner,
  StatusBadge,
} from "@moonrake/ui";
import { LockSimple } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";

export interface SiblingComponentOutputRef {
  readonly component: string;
  readonly output: string;
  readonly expression: string;
  readonly sensitive: boolean;
}

const LEGACY_APP_OUTPUTS = ["internalUrl", "host", "port", "url"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a).filter((k) => a[k] !== undefined);
    const keysB = Object.keys(b).filter((k) => b[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

export function collectSiblingOutputs(
  otherComponents: readonly api.Component[],
  instancesByName: ReadonlyMap<string, api.Instance>,
  plugins: readonly api.Plugin[],
): SiblingComponentOutputRef[] {
  const refs: SiblingComponentOutputRef[] = [];
  const seen = new Set<string>();

  const add = (component: string, output: string, sensitive: boolean) => {
    const key = `${component}.${output}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({
      component,
      output,
      expression: `\${{ ${component}.${output} }}`,
      sensitive,
    });
  };

  for (const comp of otherComponents) {
    const inst = instancesByName.get(comp.name);
    if (comp.spec.plugin && comp.spec.componentType) {
      const plugin = plugins.find((p) => p.name === comp.spec.plugin);
      const ct = plugin?.status.componentTypes?.find(
        (item) => item.id === comp.spec.componentType,
      );
      for (const out of ct?.outputs ?? []) {
        add(comp.name, out.name, out.sensitive);
      }
      for (const [name, out] of Object.entries(
        inst?.status.componentOutputs ?? {},
      )) {
        add(comp.name, name, Boolean(out.sensitive));
      }
    } else {
      for (const output of LEGACY_APP_OUTPUTS) {
        add(comp.name, output, false);
      }
    }
  }

  return refs;
}

function getVarRefFields(
  schema: JsonSchemaObject,
): { key: string; label: string }[] {
  const props = schema.properties ?? {};
  const fields: { key: string; label: string }[] = [];
  for (const [key, prop] of Object.entries(props)) {
    if (prop["x-moonrake"]?.varRef) {
      fields.push({ key, label: prop.title ?? key });
    }
  }
  return fields;
}

export function VarRefInsertBar({
  schema,
  siblingOutputs,
  values,
  onChange,
  disabled = false,
}: {
  schema: JsonSchemaObject;
  siblingOutputs: readonly SiblingComponentOutputRef[];
  values: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  disabled?: boolean;
}) {
  const varRefFields = useMemo(() => getVarRefFields(schema), [schema]);
  const [selectedField, setSelectedField] = useState(
    () => varRefFields[0]?.key ?? "",
  );

  const activeField = varRefFields.some((f) => f.key === selectedField)
    ? selectedField
    : (varRefFields[0]?.key ?? "");

  if (disabled || varRefFields.length === 0 || siblingOutputs.length === 0) {
    return null;
  }

  const insertExpression = (expression: string) => {
    if (!activeField) return;
    const current = values[activeField];
    const nextValue =
      typeof current === "string" &&
      current.length > 0 &&
      !current.includes(expression)
        ? `${current}${expression}`
        : expression;
    onChange({ ...values, [activeField]: nextValue });
  };

  return (
    <div className="space-y-2 rounded-[8px] border border-border bg-surface/70 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
          Insert sibling output reference
        </span>
        {varRefFields.length > 1 && (
          <Select
            selectSize="xs"
            wrapperClassName="w-auto min-w-32"
            aria-label="Target field for variable reference"
            value={activeField}
            onChange={(e) => setSelectedField(e.target.value)}
          >
            {varRefFields.map((field) => (
              <option key={field.key} value={field.key}>
                {field.label}
              </option>
            ))}
          </Select>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {siblingOutputs.map((ref) => (
          <button
            key={ref.expression}
            type="button"
            onClick={() => insertExpression(ref.expression)}
            title={`Insert ${ref.expression} into ${activeField}`}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[5px] border border-border bg-card px-2 py-0.5 font-mono text-[11px] text-foreground/90 transition-colors hover:border-primary/50 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
          >
            {ref.sensitive && (
              <LockSimple
                className="size-2.5 text-severity-warning-text"
                weight="regular"
              />
            )}
            <span>{ref.expression}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function PluginComponentOutputsSection({
  componentName,
  declaredOutputs,
  observedOutputs,
}: {
  componentName: string;
  declaredOutputs?: readonly api.PluginComponentTypeOutput[];
  observedOutputs?: Readonly<Record<string, api.ComponentOutputValue>>;
}) {
  const rows = useMemo(() => {
    const map = new Map<
      string,
      { name: string; description?: string; sensitive: boolean; value?: string }
    >();
    for (const item of declaredOutputs ?? []) {
      const obs = observedOutputs?.[item.name];
      const sensitive = item.sensitive || Boolean(obs?.sensitive);
      map.set(item.name, {
        name: item.name,
        description: item.description,
        sensitive,
        value: sensitive ? undefined : obs?.value,
      });
    }
    for (const [name, obs] of Object.entries(observedOutputs ?? {})) {
      if (map.has(name)) continue;
      const sensitive = Boolean(obs.sensitive);
      map.set(name, {
        name,
        sensitive,
        value: sensitive ? undefined : obs.value,
      });
    }
    return Array.from(map.values());
  }, [declaredOutputs, observedOutputs]);

  if (rows.length === 0) return null;

  return (
    <SectionCard data-testid="component-outputs-section">
      <SectionCardHeader
        title="Component outputs"
        description={
          <>
            Reference these values in other components using{" "}
            <code className="font-mono text-[11px] text-foreground/85">{`\${{ ${componentName}.OUTPUT }}`}</code>
            .
          </>
        }
      />
      <SectionCardContent className="p-0">
        <div className="divide-y divide-border/70 text-xs">
          {rows.map((row) => {
            const refExpr = `\${{ ${componentName}.${row.name} }}`;
            return (
              <div
                key={row.name}
                className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono font-medium text-foreground">
                      {row.name}
                    </span>
                    {row.sensitive && (
                      <StatusBadge tone="warning" size="sm">
                        <LockSimple className="size-2.5" weight="regular" />
                        Sensitive
                      </StatusBadge>
                    )}
                  </div>
                  {row.description && (
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      {row.description}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {row.sensitive ? (
                    <span
                      className="mr-1 font-mono text-[11.5px] tracking-wider text-muted-foreground select-none"
                      data-testid={`component-output-masked-${row.name}`}
                    >
                      ••••••••
                    </span>
                  ) : row.value ? (
                    <>
                      <span
                        className="max-w-48 truncate font-mono text-[11.5px] text-foreground/90"
                        title={row.value}
                      >
                        {row.value}
                      </span>
                      <CopyButton
                        value={row.value}
                        label="Value"
                        variant="outline"
                        title={`Copy ${row.name} value`}
                      />
                    </>
                  ) : (
                    <span className="mr-1 text-[11px] text-muted-foreground">
                      Pending
                    </span>
                  )}
                  <CopyButton
                    value={refExpr}
                    label="${{ ref }}"
                    variant="ghost"
                    title={`Copy reference ${refExpr}`}
                    className="font-mono"
                  />
                </div>
              </div>
            );
          })}
        </div>
      </SectionCardContent>
    </SectionCard>
  );
}

export function PluginSettingsTab({
  project,
  env,
  component,
  instance,
  plugins,
  siblingOutputs,
  isStagedNew = false,
  onDeleted,
}: {
  project: string;
  env: string;
  component: api.Component;
  instance?: api.Instance;
  plugins: readonly api.Plugin[];
  siblingOutputs: readonly SiblingComponentOutputRef[];
  isStagedNew?: boolean;
  onDeleted: () => void;
}) {
  const pluginName = component.spec.plugin ?? "";
  const componentTypeId = component.spec.componentType ?? "";
  const matchedPlugin = plugins.find((p) => p.name === pluginName);
  const componentTypeSummary = matchedPlugin?.status.componentTypes?.find(
    (ct) => ct.id === componentTypeId,
  );

  const activeProvider =
    instance?.status.provider ||
    instance?.spec.provider ||
    component.spec.provider ||
    undefined;

  const schemaQuery = useQuery({
    ...api.plugins.schema(pluginName, componentTypeId, activeProvider),
    enabled: Boolean(pluginName && componentTypeId),
  });

  const updateComponent = useMutation(api.components.update);
  const updateInstance = useMutation(api.instances.update);
  const deleteComponent = useMutation(api.components.remove);
  const stageChange = useMutation(api.changesets.stage);
  const can = useCan(project, env);
  const canEditComponent = can("components.update");
  const canEditInstance = can("instances.update");
  const canStage = Boolean(env) && can("changesets.write");

  const serverDisplayName = component.spec.displayName ?? "";
  const serverComponentSettings = component.spec.settings ?? {};
  const serverInstanceSettings = instance?.spec.settings ?? {};

  const [displayName, setDisplayName] = useState(serverDisplayName);
  const [componentSettings, setComponentSettings] = useState<
    Record<string, unknown>
  >(() => serverComponentSettings);
  const [instanceSettings, setInstanceSettings] = useState<
    Record<string, unknown>
  >(() => serverInstanceSettings);

  const isDisplayNameDirty = displayName.trim() !== serverDisplayName.trim();
  const isComponentDirty =
    isDisplayNameDirty ||
    !deepEqual(componentSettings, serverComponentSettings);
  const isInstanceDirty = !deepEqual(instanceSettings, serverInstanceSettings);

  const resetComponentDefaults = () => {
    setDisplayName(serverDisplayName);
    setComponentSettings(serverComponentSettings);
  };

  const resetInstanceOverrides = () => {
    setInstanceSettings(serverInstanceSettings);
  };

  const handleSaveComponentDefaults = async (
    values: Record<string, unknown>,
  ) => {
    const schemaVersion =
      componentTypeSummary?.schemaVersion ?? component.spec.schemaVersion;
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
            ...(schemaVersion !== undefined ? { schemaVersion } : {}),
            settings: values,
          },
        });
        toast.success(`Staged changes for ${component.name}`);
      } else {
        await updateComponent.mutateAsync({
          project,
          component: component.name,
          displayName: displayName.trim(),
          schemaVersion,
          settings: values,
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

  const handleSaveDisplayNameOnly = async () => {
    try {
      if (canStage) {
        await stageChange.mutateAsync({
          project,
          env,
          kind: "component",
          name: component.name,
          operation: "update",
          patch: { displayName: displayName.trim() },
        });
        toast.success(`Staged changes for ${component.name}`);
      } else {
        await updateComponent.mutateAsync({
          project,
          component: component.name,
          displayName: displayName.trim(),
        });
        toast.success("Name saved");
      }
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to save display name",
      );
    }
  };

  const handleSaveInstanceOverrides = async (
    values: Record<string, unknown>,
  ) => {
    const schemaVersion =
      componentTypeSummary?.schemaVersion ?? instance?.spec.schemaVersion;
    try {
      if (canStage) {
        await stageChange.mutateAsync({
          project,
          env,
          kind: "instance",
          name: component.name,
          operation: "update",
          patch: {
            ...(schemaVersion !== undefined ? { schemaVersion } : {}),
            settings: values,
          },
        });
        toast.success(`Staged changes for ${component.name}`);
      } else {
        await updateInstance.mutateAsync({
          project,
          env,
          component: component.name,
          schemaVersion,
          settings: values,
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

  const hasOutputs =
    Boolean(componentTypeSummary?.outputs?.length) ||
    Boolean(
      instance?.status.componentOutputs &&
        Object.keys(instance.status.componentOutputs).length > 0,
    );

  return (
    <ScrollArea className="h-full -mr-5">
      <div className="space-y-4 pr-5 pb-6">
        {/* Component metadata & project-wide schema defaults */}
        <SectionCard>
          <SectionCardHeader
            title="Component configuration"
            description="Project-wide defaults shared across environments."
            action={
              <MonoChip>
                {pluginName}/{componentTypeId}
              </MonoChip>
            }
          />
          <SectionCardContent className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel>Name</FieldLabel>
                <div className="flex items-center gap-2">
                  <Input
                    inputSize="sm"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    disabled={!canEditComponent}
                    placeholder={component.name}
                  />
                  {schemaQuery.isError && canEditComponent && (
                    <Button
                      size="sm"
                      variant="outline"
                      isDisabled={
                        !isDisplayNameDirty ||
                        updateComponent.isPending ||
                        stageChange.isPending
                      }
                      onPress={handleSaveDisplayNameOnly}
                    >
                      {(updateComponent.isPending || stageChange.isPending) && (
                        <Spinner className="size-3.5" />
                      )}
                      Save name
                    </Button>
                  )}
                </div>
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

            {schemaQuery.isPending ? (
              <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>Loading settings schema...</span>
              </div>
            ) : schemaQuery.isError ? (
              <div className="space-y-3">
                <ErrorState
                  compact
                  title="Settings schema unavailable"
                  message={
                    schemaQuery.error instanceof Error
                      ? schemaQuery.error.message
                      : "Unable to load schema from plugin."
                  }
                  onRetry={() => void schemaQuery.refetch()}
                />
                {component.spec.settings && (
                  <JsonViewer
                    value={component.spec.settings}
                    rootName="settings"
                  />
                )}
              </div>
            ) : schemaQuery.data ? (
              <div className="space-y-4">
                <VarRefInsertBar
                  schema={schemaQuery.data}
                  siblingOutputs={siblingOutputs}
                  values={componentSettings}
                  onChange={setComponentSettings}
                  disabled={!canEditComponent}
                />
                <SchemaForm
                  schema={schemaQuery.data}
                  values={componentSettings}
                  onChange={setComponentSettings}
                  onSubmit={
                    canEditComponent ? handleSaveComponentDefaults : undefined
                  }
                  scope="component"
                  mode="edit"
                  disabled={!canEditComponent}
                  isSubmitting={
                    updateComponent.isPending || stageChange.isPending
                  }
                  submitLabel="Save changes"
                  showSubmit={canEditComponent}
                  dirty={isComponentDirty}
                  onReset={resetComponentDefaults}
                />
              </div>
            ) : null}
          </SectionCardContent>
        </SectionCard>

        {/* Per-environment overrides */}
        {instance && schemaQuery.data && (
          <SectionCard>
            <SectionCardHeader
              title={`Environment overrides (${env})`}
              description="Override individual settings for this environment only."
            />
            <SectionCardContent className="space-y-4">
              <VarRefInsertBar
                schema={schemaQuery.data}
                siblingOutputs={siblingOutputs}
                values={instanceSettings}
                onChange={setInstanceSettings}
                disabled={!canEditInstance}
              />
              <SchemaForm
                schema={schemaQuery.data}
                values={instanceSettings}
                baseValues={component.spec.settings ?? {}}
                onChange={setInstanceSettings}
                onSubmit={
                  canEditInstance ? handleSaveInstanceOverrides : undefined
                }
                scope="environment"
                mode="edit"
                disabled={!canEditInstance}
                isSubmitting={updateInstance.isPending || stageChange.isPending}
                submitLabel="Save environment overrides"
                showSubmit={canEditInstance}
                dirty={isInstanceDirty}
                onReset={resetInstanceOverrides}
              />
            </SectionCardContent>
          </SectionCard>
        )}

        {/* Component outputs */}
        {hasOutputs && (
          <PluginComponentOutputsSection
            componentName={component.name}
            declaredOutputs={componentTypeSummary?.outputs}
            observedOutputs={instance?.status.componentOutputs}
          />
        )}

        {/* Danger zone */}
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
