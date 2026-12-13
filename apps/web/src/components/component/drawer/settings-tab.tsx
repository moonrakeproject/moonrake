import {
  Button,
  DangerZone,
  Field,
  FieldLabel,
  Input,
  ScrollArea,
  SectionCard,
  SectionCardContent,
  SectionCardFooter,
  SectionCardHeader,
  Select,
  Spinner,
  Textarea,
} from "@moonrake/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { PullSecretSelect } from "@/components/component/pull-secret-select";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { EnvVarEditor } from "./env-var-editor-section";
import { InstanceSecretsSection } from "./instance-secrets-section";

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
        (ls.name !== rs.name ||
          ls.key !== rs.key ||
          ls.scope !== rs.scope ||
          ls.store !== rs.store))
    ) {
      return false;
    }
  }
  return true;
}

export interface SettingsTabProps {
  project: string;
  env: string;
  component: api.Component;
  instance?: api.Instance;
  otherComponents: api.Component[];
  isStagedNew?: boolean;
  stagedInstanceKey?: string;
  onDeleted: () => void;
}

export function SettingsTab({
  project,
  env,
  component,
  instance,
  otherComponents,
  isStagedNew = false,
  stagedInstanceKey = "",
  onDeleted,
}: SettingsTabProps) {
  const { data: registries = [] } = useQuery(api.registries.available(project));
  const updateComponent = useMutation(api.components.update);
  const deleteComponent = useMutation(api.components.remove);
  const stageChange = useMutation(api.changesets.stage);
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
                  <FieldLabel>Display name</FieldLabel>
                  <Input
                    inputSize="sm"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    disabled={!canEditComponent}
                    placeholder={component.name}
                  />
                </Field>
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
              </div>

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
