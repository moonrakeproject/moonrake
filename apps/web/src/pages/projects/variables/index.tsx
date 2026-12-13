import {
  Button,
  CopyButton,
  EmptyState,
  ErrorState,
  Input,
  MonoChip,
  PageHeader,
  SectionCard,
  SectionCardContent,
  SectionCardFooter,
  Skeleton,
  Spinner,
  StatusBadge,
} from "@moonrake/ui";
import {
  Eye,
  EyeSlash,
  Key,
  LockKey,
  Plus,
  Trash,
} from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type * as React from "react";
import { useMemo, useRef, useState } from "react";
import { useParams } from "react-router";
import { toast } from "sonner";
import { ChangesetBar, changesetUtils } from "@/components/changeset";
import {
  envLabel,
  useActiveEnvironment,
} from "@/components/project/env-switcher";
import * as api from "@/lib/api";
import { useChangesetStream } from "@/lib/api/changeset-stream";
import { useCan } from "@/lib/auth";
import { cn } from "@/lib/utils";

interface VariableSectionArgs {
  eyebrow: string;
  title: string;
  badges?: React.ReactNode;
  description: React.ReactNode;
  bordered?: boolean;
  children: React.ReactNode;
}

function VariableSection({
  eyebrow,
  title,
  badges,
  description,
  bordered = true,
  children,
}: VariableSectionArgs) {
  return (
    <section
      className={
        bordered
          ? "grid grid-cols-1 gap-6 border-t border-border pt-8 lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-12"
          : "grid grid-cols-1 gap-6 lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-12"
      }
    >
      <div className="space-y-1.5">
        <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
          {eyebrow}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[15px] font-medium tracking-[-0.015em] text-foreground">
            {title}
          </h2>
          {badges}
        </div>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          {description}
        </p>
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

export default function SharedVariables() {
  const { project = "" } = useParams();
  const projectQuery = useQuery({
    ...api.projects.get(project),
    enabled: !!project,
  });
  const {
    active: activeEnv,
    isSuccess: envSuccess,
    isFetching: envFetching,
  } = useActiveEnvironment(project);
  const envName = activeEnv?.name ?? "";
  const can = useCan(project, envName);
  const canProject = can("project.update");
  const canEnv = can("environment.update");
  const canReadChangesets = can("changesets.read");
  const canStage = Boolean(envName) && can("changesets.write");

  const secretsQuery = useQuery({
    ...api.secrets.list(project, envName),
    enabled: !!project && !!envName && can("secrets.list"),
  });
  const changesetQuery = useQuery({
    ...api.changesets.get(project, envName),
    enabled: !!project && !!envName && canReadChangesets,
  });

  useChangesetStream(project, envName, canReadChangesets);

  const updateProject = useMutation(api.projects.update);
  const updateEnv = useMutation(api.environments.update);
  const upsertSecret = useMutation(api.secrets.upsert);
  const deleteSecret = useMutation(api.secrets.remove);
  const stageChange = useMutation(api.changesets.stage);
  const discardChange = useMutation(api.changesets.discardChange);

  const projKeyRef = useRef<HTMLInputElement>(null);
  const envKeyRef = useRef<HTMLInputElement>(null);
  const secNameRef = useRef<HTMLInputElement>(null);

  const [projKey, setProjKey] = useState("");
  const [projVal, setProjVal] = useState("");
  const [envKey, setEnvKey] = useState("");
  const [envVal, setEnvVal] = useState("");

  const [secName, setSecName] = useState("");
  const [secKey, setSecKey] = useState("");
  const [secVal, setSecVal] = useState("");
  const [showSecVal, setShowSecVal] = useState(false);

  const projectVars = projectQuery.data?.spec.variables ?? [];
  const liveEnvVars = useMemo(
    () => activeEnv?.spec.variables ?? [],
    [activeEnv?.spec.variables],
  );
  const liveSecrets = useMemo(
    () => secretsQuery.data ?? [],
    [secretsQuery.data],
  );
  const liveSecretNames = useMemo(
    () => new Set(liveSecrets.map((s) => s.name)),
    [liveSecrets],
  );
  const stagedChanges = useMemo(
    () => changesetQuery.data?.changes ?? [],
    [changesetQuery.data?.changes],
  );
  const mergedEnvVars = useMemo(
    () =>
      changesetUtils.mergeEnvironmentVariables({
        live: liveEnvVars,
        changes: stagedChanges,
        envName,
      }),
    [liveEnvVars, stagedChanges, envName],
  );
  const envVarRows = mergedEnvVars.rows;
  const effectiveEnvVars = mergedEnvVars.effective;
  const mergedSecretRows = useMemo(
    () =>
      changesetUtils.mergeSecrets({
        live: liveSecrets,
        changes: stagedChanges,
      }),
    [liveSecrets, stagedChanges],
  );

  const addProjectVar = () => {
    const name = projKey.trim();
    if (!name || !project || updateProject.isPending) return;
    const next = [
      ...projectVars.filter((v) => v.name !== name),
      { name, value: projVal },
    ];
    updateProject.mutate(
      { name: project, variables: next },
      {
        onSuccess: () => {
          setProjKey("");
          setProjVal("");
          toast.success("Project variable saved");
          projKeyRef.current?.focus();
        },
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to save variable",
          ),
      },
    );
  };

  const removeProjectVar = (name: string) => {
    if (!project) return;
    updateProject.mutate(
      {
        name: project,
        variables: projectVars.filter((v) => v.name !== name),
      },
      {
        onSuccess: () => toast.success(`Removed ${name}`),
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to remove variable",
          ),
      },
    );
  };

  const envBusy =
    updateEnv.isPending || stageChange.isPending || discardChange.isPending;
  const secretBusy =
    upsertSecret.isPending ||
    deleteSecret.isPending ||
    stageChange.isPending;

  const shouldDiscardStagedEnv = (nextVars: api.EnvVar[]): boolean => {
    const existing = mergedEnvVars.stagedChange;
    if (!existing) return false;
    const hasOtherPatchFields = Object.keys(existing.patch ?? {}).some(
      (k) => k !== "variables",
    );
    return (
      !hasOtherPatchFields &&
      changesetUtils.envVarsEqual(nextVars, liveEnvVars)
    );
  };

  const addEnvVar = () => {
    const name = envKey.trim();
    if (!name || !project || !envName || envBusy) return;
    const next = [
      ...effectiveEnvVars.filter((v) => v.name !== name),
      { name, value: envVal },
    ];
    if (canStage) {
      if (shouldDiscardStagedEnv(next)) {
        discardChange.mutate(
          {
            project,
            env: envName,
            kind: "environment",
            name: mergedEnvVars.stagedChange?.name ?? envName,
          },
          {
            onSuccess: () => {
              setEnvKey("");
              setEnvVal("");
              toast.success("Restored environment variable");
              envKeyRef.current?.focus();
            },
            onError: (err) =>
              toast.error(
                err instanceof Error ? err.message : "Failed to update variable",
              ),
          },
        );
        return;
      }
      stageChange.mutate(
        {
          project,
          env: envName,
          kind: "environment",
          name: envName,
          operation: "update",
          patch: { variables: next },
        },
        {
          onSuccess: () => {
            setEnvKey("");
            setEnvVal("");
            toast.success(`Staged ${name} — deploy to apply`);
            envKeyRef.current?.focus();
          },
          onError: (err) =>
            toast.error(
              err instanceof Error ? err.message : "Failed to stage variable",
            ),
        },
      );
      return;
    }

    updateEnv.mutate(
      { project, env: envName, variables: next },
      {
        onSuccess: () => {
          setEnvKey("");
          setEnvVal("");
          toast.success("Environment variable saved");
          envKeyRef.current?.focus();
        },
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to save variable",
          ),
      },
    );
  };

  const removeEnvVar = (name: string) => {
    if (!project || !envName || envBusy) return;
    const next = effectiveEnvVars.filter((v) => v.name !== name);
    if (canStage) {
      if (shouldDiscardStagedEnv(next)) {
        discardChange.mutate(
          {
            project,
            env: envName,
            kind: "environment",
            name: mergedEnvVars.stagedChange?.name ?? envName,
          },
          {
            onSuccess: () => toast.success(`Discarded staged ${name}`),
            onError: (err) =>
              toast.error(
                err instanceof Error ? err.message : "Failed to remove variable",
              ),
          },
        );
        return;
      }
      stageChange.mutate(
        {
          project,
          env: envName,
          kind: "environment",
          name: envName,
          operation: "update",
          patch: { variables: next },
        },
        {
          onSuccess: () => toast.success(`Staged removal of ${name}`),
          onError: (err) =>
            toast.error(
              err instanceof Error ? err.message : "Failed to remove variable",
            ),
        },
      );
      return;
    }

    updateEnv.mutate(
      {
        project,
        env: envName,
        variables: next,
      },
      {
        onSuccess: () => toast.success(`Removed ${name}`),
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to remove variable",
          ),
      },
    );
  };

  const addSecret = () => {
    const name = secName.trim().toLowerCase();
    const key = secKey.trim();
    if (!name || !key || !secVal || !project || !envName || secretBusy) {
      return;
    }
    if (canStage) {
      const operation = changesetUtils.resolveSecretStageOp({
        name,
        liveSecretNames,
        changes: stagedChanges,
      });
      stageChange.mutate(
        {
          project,
          env: envName,
          kind: "secret",
          name,
          operation,
          patch: { keys: [key] },
          secretData: { [key]: secVal },
        },
        {
          onSuccess: () => {
            setSecName("");
            setSecKey("");
            setSecVal("");
            setShowSecVal(false);
            toast.success(`Staged secret ${name} — deploy to apply`);
            secNameRef.current?.focus();
          },
          onError: (err) =>
            toast.error(
              err instanceof Error ? err.message : "Failed to stage secret",
            ),
        },
      );
      return;
    }

    upsertSecret.mutate(
      { project, env: envName, name, data: { [key]: secVal } },
      {
        onSuccess: () => {
          setSecName("");
          setSecKey("");
          setSecVal("");
          setShowSecVal(false);
          toast.success("Secret saved");
          secNameRef.current?.focus();
        },
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to save secret",
          ),
      },
    );
  };

  const removeSecret = (name: string) => {
    if (!project || !envName || secretBusy) return;
    if (canStage) {
      const isStagedNew = !liveSecretNames.has(name);
      stageChange.mutate(
        {
          project,
          env: envName,
          kind: "secret",
          name,
          operation: "delete",
        },
        {
          onSuccess: () =>
            toast.success(
              isStagedNew
                ? `Discarded secret ${name}`
                : `Staged deletion of ${name}`,
            ),
          onError: (err) =>
            toast.error(
              err instanceof Error ? err.message : "Failed to remove secret",
            ),
        },
      );
      return;
    }

    deleteSecret.mutate(
      { project, env: envName, name },
      {
        onSuccess: () => toast.success(`Deleted ${name}`),
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to delete secret",
          ),
      },
    );
  };

  const envLoading = !envSuccess && envFetching;
  const activeNamespace = activeEnv
    ? (activeEnv.status.namespace ?? `${project}-${activeEnv.name}`)
    : "";

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Project"
        title="Variables & Secrets"
        badge={
          activeEnv ? <MonoChip>{envLabel(activeEnv)}</MonoChip> : undefined
        }
        description={
          <>
            Shared plain variables injected into components, plus write-only
            secrets for{" "}
            <span className="font-mono text-foreground/85">secretRef</span>.
          </>
        }
      />

      {projectQuery.isError ? (
        <ErrorState
          title="Unable to load variables"
          error={projectQuery.error}
          onRetry={() => {
            void projectQuery.refetch();
          }}
        />
      ) : (
        <div className="space-y-8">
          {/* Section 1: Project-wide inherited variables */}
          <VariableSection
            bordered={false}
            eyebrow="Inherited"
            title="Project variables"
            badges={
              !projectQuery.isLoading ? (
                <MonoChip tone="muted">{projectVars.length}</MonoChip>
              ) : undefined
            }
            description={
              <>
                Inherited by every component across all environments of{" "}
                <span className="font-mono text-foreground/80">{project}</span>.
                Environment variables with the same key take precedence.
              </>
            }
          >
            <SectionCard>
              <SectionCardContent className="p-0">
                {projectQuery.isLoading ? (
                  <div className="space-y-2 p-5">
                    <Skeleton className="h-9 w-full rounded-md" />
                    <Skeleton className="h-9 w-full rounded-md" />
                  </div>
                ) : projectVars.length === 0 ? (
                  <EmptyState
                    compact
                    title="No project variables"
                    description="Variables added here are injected into every environment."
                  />
                ) : (
                  <div className="divide-y divide-border">
                    {projectVars.map((v) => (
                      <div
                        key={v.name}
                        className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_auto] items-center gap-4 px-5 py-3 transition-colors hover:bg-muted/35"
                        data-testid="project-var-row"
                      >
                        <span className="truncate font-mono text-xs font-medium text-foreground">
                          {v.name}
                        </span>
                        <span className="truncate font-mono text-xs text-muted-foreground">
                          {v.value ?? ""}
                        </span>
                        <div className="flex items-center gap-1">
                          <CopyButton
                            value={v.value ?? ""}
                            title={`Copy value of ${v.name}`}
                          />
                          {canProject && (
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label={`Delete project variable ${v.name}`}
                              className="text-muted-foreground hover:text-destructive"
                              onPress={() => removeProjectVar(v.name)}
                            >
                              <Trash className="size-3.5" weight="regular" />
                            </Button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </SectionCardContent>
              {canProject && (
                <SectionCardFooter>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      addProjectVar();
                    }}
                    className="flex w-full flex-col gap-2 sm:flex-row sm:items-center"
                  >
                    <Input
                      ref={projKeyRef}
                      inputSize="sm"
                      placeholder="KEY"
                      value={projKey}
                      onChange={(e) => setProjKey(e.target.value)}
                      className="font-mono text-xs sm:max-w-52"
                      data-testid="project-var-key"
                    />
                    <Input
                      inputSize="sm"
                      placeholder="value"
                      value={projVal}
                      onChange={(e) => setProjVal(e.target.value)}
                      className="flex-1 font-mono text-xs"
                      data-testid="project-var-value"
                    />
                    <Button
                      type="submit"
                      size="sm"
                      isDisabled={!projKey.trim() || updateProject.isPending}
                      data-testid="project-var-add"
                    >
                      {updateProject.isPending ? (
                        <Spinner className="size-3.5" />
                      ) : (
                        <Plus className="size-3.5" weight="regular" />
                      )}
                      Add
                    </Button>
                  </form>
                </SectionCardFooter>
              )}
            </SectionCard>
          </VariableSection>

          {/* Section 2: Environment variables */}
          {(envLoading || activeEnv) && (
            <VariableSection
              eyebrow="Environment"
              title="Environment variables"
              badges={
                activeEnv ? (
                  <>
                    <MonoChip tone="accent">{envLabel(activeEnv)}</MonoChip>
                    <MonoChip tone="muted">{effectiveEnvVars.length}</MonoChip>
                  </>
                ) : undefined
              }
              description={
                activeEnv ? (
                  <>
                    Overrides project variables in{" "}
                    <span className="font-mono text-foreground/80">
                      {activeNamespace}
                    </span>
                    .
                  </>
                ) : (
                  "Variables scoped to the active environment."
                )
              }
            >
              {envLoading ? (
                <SectionCard>
                  <SectionCardContent className="space-y-2">
                    <Skeleton className="h-9 w-full rounded-md" />
                    <Skeleton className="h-9 w-full rounded-md" />
                  </SectionCardContent>
                </SectionCard>
              ) : (
                activeEnv && (
                  <SectionCard>
                    <SectionCardContent className="p-0">
                      {envVarRows.length === 0 ? (
                        <EmptyState
                          compact
                          title="No environment variables"
                          description={`Add variables specific to ${envLabel(activeEnv)}.`}
                        />
                      ) : (
                        <div className="divide-y divide-border">
                          {envVarRows.map(({ envVar: v, stagedState }) => (
                            <div
                              key={v.name}
                              data-testid="env-var-row"
                              data-staged-state={stagedState}
                              className={cn(
                                "grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_auto] items-center gap-4 px-5 py-3 transition-colors hover:bg-muted/35",
                                stagedState === "removing" && "opacity-65",
                              )}
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <span
                                  className={cn(
                                    "truncate font-mono text-xs font-medium text-foreground",
                                    stagedState === "removing" && "line-through",
                                  )}
                                >
                                  {v.name}
                                </span>
                                {stagedState === "added" && (
                                  <StatusBadge tone="success" size="sm">
                                    Staged
                                  </StatusBadge>
                                )}
                                {stagedState === "modified" && (
                                  <StatusBadge tone="warning" size="sm">
                                    Staged
                                  </StatusBadge>
                                )}
                                {stagedState === "removing" && (
                                  <StatusBadge tone="critical" size="sm">
                                    Removing
                                  </StatusBadge>
                                )}
                              </div>
                              <span
                                className={cn(
                                  "truncate font-mono text-xs text-muted-foreground",
                                  stagedState === "removing" && "line-through",
                                )}
                              >
                                {v.value ?? ""}
                              </span>
                              <div className="flex items-center gap-1">
                                <CopyButton
                                  value={v.value ?? ""}
                                  title={`Copy value of ${v.name}`}
                                />
                                {canEnv && stagedState !== "removing" && (
                                  <Button
                                    size="icon-xs"
                                    variant="ghost"
                                    aria-label={`Delete environment variable ${v.name}`}
                                    className="text-muted-foreground hover:text-destructive"
                                    onPress={() => removeEnvVar(v.name)}
                                  >
                                    <Trash
                                      className="size-3.5"
                                      weight="regular"
                                    />
                                  </Button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </SectionCardContent>
                    {canEnv && (
                      <SectionCardFooter>
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            addEnvVar();
                          }}
                          className="flex w-full flex-col gap-2 sm:flex-row sm:items-center"
                        >
                          <Input
                            ref={envKeyRef}
                            inputSize="sm"
                            placeholder="KEY"
                            value={envKey}
                            onChange={(e) => setEnvKey(e.target.value)}
                            className="font-mono text-xs sm:max-w-52"
                            data-testid="env-var-key"
                          />
                          <Input
                            inputSize="sm"
                            placeholder="value"
                            value={envVal}
                            onChange={(e) => setEnvVal(e.target.value)}
                            className="flex-1 font-mono text-xs"
                            data-testid="env-var-value"
                          />
                          <Button
                            type="submit"
                            size="sm"
                            isDisabled={!envKey.trim() || envBusy}
                            data-testid="env-var-add"
                          >
                            {envBusy ? (
                              <Spinner className="size-3.5" />
                            ) : (
                              <Plus className="size-3.5" weight="regular" />
                            )}
                            Add
                          </Button>
                        </form>
                      </SectionCardFooter>
                    )}
                  </SectionCard>
                )
              )}
            </VariableSection>
          )}

          {/* Section 3: Environment Secrets */}
          {activeEnv && can("secrets.list") && (
            <VariableSection
              eyebrow="Encrypted"
              title="Environment secrets"
              badges={
                <>
                  <MonoChip tone="accent">{envLabel(activeEnv)}</MonoChip>
                  {!secretsQuery.isLoading && (
                    <MonoChip tone="muted">{mergedSecretRows.length}</MonoChip>
                  )}
                </>
              }
              description={
                <>
                  Write-only secrets scoped to{" "}
                  <span className="font-mono text-foreground/80">
                    {activeNamespace}
                  </span>{" "}
                  and referenced via{" "}
                  <span className="font-mono text-foreground/80">
                    secretRef
                  </span>
                  .
                </>
              }
            >
              <SectionCard>
                <SectionCardContent className="p-0">
                  {secretsQuery.isLoading ? (
                    <div className="space-y-2 p-5">
                      <Skeleton className="h-9 w-full rounded-md" />
                      <Skeleton className="h-9 w-full rounded-md" />
                    </div>
                  ) : secretsQuery.isError ? (
                    <div className="p-4">
                      <ErrorState
                        compact
                        title="Unable to load secrets"
                        error={secretsQuery.error}
                        onRetry={() => {
                          void secretsQuery.refetch();
                        }}
                      />
                    </div>
                  ) : mergedSecretRows.length === 0 ? (
                    <EmptyState
                      compact
                      icon={<LockKey weight="regular" />}
                      title="No secrets in this environment"
                      description="Secret values are write-only and stored securely by the cluster."
                    />
                  ) : (
                    <div className="divide-y divide-border">
                      {mergedSecretRows.map(({ secret: s, stagedOp }) => (
                        <div
                          key={s.name}
                          data-testid="env-secret-row"
                          data-staged-op={stagedOp}
                          className={cn(
                            "grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_auto] items-center gap-4 px-5 py-3 transition-colors hover:bg-muted/35",
                            stagedOp === "delete" && "opacity-65",
                          )}
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <Key
                              className="size-3.5 shrink-0 text-muted-foreground"
                              weight="regular"
                            />
                            <span
                              className={cn(
                                "truncate font-mono text-xs font-medium text-foreground",
                                stagedOp === "delete" && "line-through",
                              )}
                            >
                              {s.name}
                            </span>
                            {stagedOp === "create" && (
                              <StatusBadge tone="success" size="sm">
                                Staged
                              </StatusBadge>
                            )}
                            {stagedOp === "update" && (
                              <StatusBadge tone="warning" size="sm">
                                Staged
                              </StatusBadge>
                            )}
                            {stagedOp === "delete" && (
                              <StatusBadge tone="critical" size="sm">
                                Removing
                              </StatusBadge>
                            )}
                          </div>
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            {s.keys.map((key) => (
                              <MonoChip key={key} tone="muted">
                                {key}
                              </MonoChip>
                            ))}
                            <span
                              className="font-mono text-[11px] tracking-widest text-muted-foreground/55 select-none"
                              title="Write-only secret value"
                            >
                              ••••••••
                            </span>
                            <span className="font-mono text-[10.5px] text-muted-foreground/70">
                              write-only
                            </span>
                          </div>
                          <div className="flex items-center gap-1">
                            <CopyButton
                              value={s.name}
                              title={`Copy secret name ${s.name}`}
                            />
                            {can("secrets.manage") && stagedOp !== "delete" && (
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label={`Delete secret ${s.name}`}
                                className="text-muted-foreground hover:text-destructive"
                                onPress={() => removeSecret(s.name)}
                              >
                                <Trash className="size-3.5" weight="regular" />
                              </Button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </SectionCardContent>
                {can("secrets.manage") && (
                  <SectionCardFooter>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        addSecret();
                      }}
                      className="flex w-full flex-col gap-2 sm:flex-row sm:items-center"
                    >
                      <Input
                        ref={secNameRef}
                        inputSize="sm"
                        placeholder="secret-name"
                        value={secName}
                        onChange={(e) => setSecName(e.target.value)}
                        className="font-mono text-xs sm:max-w-44"
                        data-testid="env-secret-name"
                      />
                      <Input
                        inputSize="sm"
                        placeholder="KEY"
                        value={secKey}
                        onChange={(e) => setSecKey(e.target.value)}
                        className="font-mono text-xs sm:max-w-40"
                        data-testid="env-secret-key"
                      />
                      <div className="relative flex flex-1 items-center">
                        <Input
                          inputSize="sm"
                          type={showSecVal ? "text" : "password"}
                          placeholder="secret value"
                          value={secVal}
                          onChange={(e) => setSecVal(e.target.value)}
                          className="pr-8 font-mono text-xs"
                          data-testid="env-secret-value"
                        />
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={
                            showSecVal
                              ? "Hide secret value"
                              : "Show secret value"
                          }
                          className="absolute right-0.5 text-muted-foreground hover:text-foreground"
                          onPress={() => setShowSecVal((v) => !v)}
                        >
                          {showSecVal ? (
                            <EyeSlash className="size-3.5" weight="regular" />
                          ) : (
                            <Eye className="size-3.5" weight="regular" />
                          )}
                        </Button>
                      </div>
                      <Button
                        type="submit"
                        size="sm"
                        isDisabled={
                          !secName.trim() ||
                          !secKey.trim() ||
                          !secVal ||
                          secretBusy
                        }
                        data-testid="env-secret-save"
                      >
                        {secretBusy ? (
                          <Spinner className="size-3.5" />
                        ) : (
                          <Plus className="size-3.5" weight="regular" />
                        )}
                        Save
                      </Button>
                    </form>
                  </SectionCardFooter>
                )}
              </SectionCard>
            </VariableSection>
          )}
        </div>
      )}

      {envName && (
        <ChangesetBar
          project={project}
          env={envName}
          className="sticky bottom-4 z-30 mx-auto w-fit"
        />
      )}
    </div>
  );
}
