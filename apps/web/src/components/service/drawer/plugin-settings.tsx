import {
  Button,
  DangerZone,
  ErrorState,
  Field,
  FieldLabel,
  Input,
  type JsonSchemaObject,
  JsonViewer,
  SchemaForm,
  ScrollArea,
  Spinner,
  StatusBadge,
} from "@moonrake/ui";
import { Check, CircleNotch, Copy, LockSimple } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";

export interface SiblingServiceOutputRef {
  readonly service: string;
  readonly output: string;
  readonly expression: string;
  readonly sensitive: boolean;
}

const LEGACY_APP_OUTPUTS = ["internalUrl", "host", "port", "url"] as const;

export function collectSiblingOutputs(
  otherServices: readonly api.Service[],
  instancesByName: ReadonlyMap<string, api.ServiceInstance>,
  plugins: readonly api.Plugin[],
): SiblingServiceOutputRef[] {
  const refs: SiblingServiceOutputRef[] = [];
  const seen = new Set<string>();

  const add = (service: string, output: string, sensitive: boolean) => {
    const key = `${service}.${output}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({
      service,
      output,
      expression: `\${{ ${service}.${output} }}`,
      sensitive,
    });
  };

  for (const svc of otherServices) {
    const si = instancesByName.get(svc.name);
    if (svc.spec.plugin && svc.spec.serviceType) {
      const plugin = plugins.find((p) => p.name === svc.spec.plugin);
      const st = plugin?.status.serviceTypes?.find(
        (item) => item.id === svc.spec.serviceType,
      );
      for (const out of st?.outputs ?? []) {
        add(svc.name, out.name, out.sensitive);
      }
      for (const [name, out] of Object.entries(si?.status.serviceOutputs ?? {})) {
        add(svc.name, name, Boolean(out.sensitive));
      }
    } else {
      for (const output of LEGACY_APP_OUTPUTS) {
        add(svc.name, output, false);
      }
    }
  }

  return refs;
}

function getVarRefFields(schema: JsonSchemaObject): { key: string; label: string }[] {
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
  siblingOutputs: readonly SiblingServiceOutputRef[];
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
      typeof current === "string" && current.length > 0 && !current.includes(expression)
        ? `${current}${expression}`
        : expression;
    onChange({ ...values, [activeField]: nextValue });
  };

  return (
    <div className="rounded-lg border border-border/80 bg-muted/30 p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-muted-foreground">
          Insert sibling service output reference
        </span>
        {varRefFields.length > 1 && (
          <select
            aria-label="Target field for variable reference"
            value={activeField}
            onChange={(e) => setSelectedField(e.target.value)}
            className="h-6.5 rounded border border-border bg-background px-2 text-[11px] text-foreground"
          >
            {varRefFields.map((field) => (
              <option key={field.key} value={field.key}>
                {field.label}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {siblingOutputs.map((ref) => (
          <button
            key={ref.expression}
            type="button"
            onClick={() => insertExpression(ref.expression)}
            title={`Insert ${ref.expression} into ${activeField}`}
            className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 font-mono text-[11px] text-foreground/90 hover:border-primary/50 hover:text-primary transition-colors"
          >
            {ref.sensitive && <LockSimple className="size-2.5 text-amber-500" />}
            <span>{ref.expression}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function SmallCopyButton({ value, label }: { value: string; label: string }) {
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
      className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/60 hover:bg-muted hover:text-foreground transition-colors"
    >
      {copied ? (
        <Check className="size-3 text-emerald-500" weight="regular" />
      ) : (
        <Copy className="size-3" weight="regular" />
      )}
    </button>
  );
}

export function PluginServiceOutputsSection({
  serviceName,
  declaredOutputs,
  observedOutputs,
}: {
  serviceName: string;
  declaredOutputs?: readonly api.PluginServiceTypeOutput[];
  observedOutputs?: Readonly<Record<string, api.ServiceOutputValue>>;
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
    <div className="space-y-2.5" data-testid="service-outputs-section">
      <div>
        <h3 className="text-[13px] font-medium">Service outputs</h3>
        <p className="text-xs text-muted-foreground">
          Reference these values in other services using{" "}
          <code className="font-mono text-[11px]">{`\${{ ${serviceName}.OUTPUT }}`}</code>.
        </p>
      </div>
      <div className="divide-y divide-border/70 rounded-md border border-border/80 text-xs">
        {rows.map((row) => {
          const refExpr = `\${{ ${serviceName}.${row.name} }}`;
          return (
            <div
              key={row.name}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="font-mono font-medium text-foreground">
                    {row.name}
                  </span>
                  {row.sensitive && (
                    <StatusBadge tone="warning" size="sm">
                      <LockSimple className="size-2.5" />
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
              <div className="flex items-center gap-2">
                {row.sensitive ? (
                  <span
                    className="font-mono text-[11.5px] tracking-wider text-muted-foreground select-none"
                    data-testid={`service-output-masked-${row.name}`}
                  >
                    ••••••••
                  </span>
                ) : row.value ? (
                  <span className="inline-flex items-center gap-1 font-mono text-[11.5px] text-foreground/90">
                    <span className="max-w-52 truncate" title={row.value}>
                      {row.value}
                    </span>
                    <SmallCopyButton value={row.value} label={row.name} />
                  </span>
                ) : (
                  <span className="text-[11px] text-muted-foreground">
                    Pending
                  </span>
                )}
                <SmallCopyButton value={refExpr} label={`reference ${refExpr}`} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function PluginSettingsTab({
  project,
  env,
  service,
  instance,
  plugins,
  siblingOutputs,
  onDeleted,
}: {
  project: string;
  env: string;
  service: api.Service;
  instance?: api.ServiceInstance;
  plugins: readonly api.Plugin[];
  siblingOutputs: readonly SiblingServiceOutputRef[];
  onDeleted: () => void;
}) {
  const pluginName = service.spec.plugin ?? "";
  const serviceTypeId = service.spec.serviceType ?? "";
  const matchedPlugin = plugins.find((p) => p.name === pluginName);
  const serviceTypeSummary = matchedPlugin?.status.serviceTypes?.find(
    (st) => st.id === serviceTypeId,
  );

  const schemaQuery = useQuery({
    ...api.plugins.schema(pluginName, serviceTypeId),
    enabled: Boolean(pluginName && serviceTypeId),
  });

  const updateService = useMutation(api.services.update);
  const updateInstance = useMutation(api.instances.update);
  const deleteService = useMutation(api.services.remove);
  const can = useCan(project, env);
  const canEditService = can("services.update");
  const canEditInstance = can("instances.update");

  const [displayName, setDisplayName] = useState(service.spec.displayName ?? "");
  const [serviceSettings, setServiceSettings] = useState<
    Record<string, unknown>
  >(() => service.spec.settings ?? {});
  const [instanceSettings, setInstanceSettings] = useState<
    Record<string, unknown>
  >(() => instance?.spec.settings ?? {});

  const handleSaveServiceDefaults = async (values: Record<string, unknown>) => {
    try {
      await updateService.mutateAsync({
        project,
        service: service.name,
        displayName: displayName.trim(),
        schemaVersion:
          serviceTypeSummary?.schemaVersion ?? service.spec.schemaVersion,
        settings: values,
      });
      toast.success("Service settings saved");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to save service settings",
      );
    }
  };

  const handleSaveDisplayNameOnly = async () => {
    try {
      await updateService.mutateAsync({
        project,
        service: service.name,
        displayName: displayName.trim(),
      });
      toast.success("Display name saved");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to save display name",
      );
    }
  };

  const handleSaveInstanceOverrides = async (
    values: Record<string, unknown>,
  ) => {
    try {
      await updateInstance.mutateAsync({
        project,
        env,
        service: service.name,
        schemaVersion:
          serviceTypeSummary?.schemaVersion ?? instance?.spec.schemaVersion,
        settings: values,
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
    <ScrollArea className="h-full -mr-5">
      <div className="divide-y divide-border/70 pr-5 pb-6">
        {/* Service metadata & project-wide schema defaults */}
        <div className="space-y-4 pb-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-[13.5px] font-medium">Service configuration</h3>
              <p className="text-xs text-muted-foreground">
                Project-wide defaults shared across environments.
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <StatusBadge tone="neutral" size="sm">
                {pluginName}/{serviceTypeId}
              </StatusBadge>
            </div>
          </div>

          <Field>
            <FieldLabel className="text-xs text-muted-foreground">
              Display name
            </FieldLabel>
            <div className="flex items-center gap-2">
              <Input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                disabled={!canEditService}
                placeholder={service.name}
                className="h-8 text-xs"
              />
              {schemaQuery.isError && canEditService && (
                <Button
                  size="sm"
                  variant="outline"
                  isDisabled={updateService.isPending}
                  onPress={handleSaveDisplayNameOnly}
                >
                  {updateService.isPending && (
                    <CircleNotch className="animate-spin" />
                  )}
                  Save name
                </Button>
              )}
            </div>
          </Field>

          {schemaQuery.isPending ? (
            <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>Loading settings schema...</span>
            </div>
          ) : schemaQuery.isError ? (
            <div className="space-y-3">
              <ErrorState
                title="Settings schema unavailable"
                message={
                  schemaQuery.error instanceof Error
                    ? schemaQuery.error.message
                    : "Unable to load schema from plugin."
                }
                onRetry={() => void schemaQuery.refetch()}
              />
              {service.spec.settings && (
                <JsonViewer
                  value={service.spec.settings}
                  rootName="settings"
                />
              )}
            </div>
          ) : schemaQuery.data ? (
            <div className="space-y-3">
              <VarRefInsertBar
                schema={schemaQuery.data}
                siblingOutputs={siblingOutputs}
                values={serviceSettings}
                onChange={setServiceSettings}
                disabled={!canEditService}
              />
              <SchemaForm
                schema={schemaQuery.data}
                values={serviceSettings}
                onChange={setServiceSettings}
                onSubmit={canEditService ? handleSaveServiceDefaults : undefined}
                scope="service"
                mode="edit"
                disabled={!canEditService}
                isSubmitting={updateService.isPending}
                submitLabel="Save changes"
                showSubmit={canEditService}
              />
            </div>
          ) : null}
        </div>

        {/* Per-environment overrides */}
        {instance && schemaQuery.data && (
          <div className="space-y-4 py-5">
            <div>
              <h3 className="text-[13.5px] font-medium">
                Environment overrides ({env})
              </h3>
              <p className="text-xs text-muted-foreground">
                Override individual settings for this environment only.
              </p>
            </div>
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
              baseValues={service.spec.settings ?? {}}
              onChange={setInstanceSettings}
              onSubmit={
                canEditInstance ? handleSaveInstanceOverrides : undefined
              }
              scope="environment"
              mode="edit"
              disabled={!canEditInstance}
              isSubmitting={updateInstance.isPending}
              submitLabel="Save environment overrides"
              showSubmit={canEditInstance}
            />
          </div>
        )}

        {/* Service outputs */}
        {(Boolean(serviceTypeSummary?.outputs?.length) ||
          Boolean(
            instance?.status.serviceOutputs &&
              Object.keys(instance.status.serviceOutputs).length > 0,
          )) && (
          <div className="py-5">
            <PluginServiceOutputsSection
              serviceName={service.name}
              declaredOutputs={serviceTypeSummary?.outputs}
              observedOutputs={instance?.status.serviceOutputs}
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
