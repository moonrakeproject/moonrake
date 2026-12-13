import {
  ActionButton,
  Button,
  CopyButton,
  DangerZone,
  EmptyState,
  ErrorState,
  Field,
  FieldError,
  FieldLabel,
  Input,
  PageHeader,
  PageSection,
  SectionCard,
  SectionCardContent,
  SectionCardFooter,
  Skeleton,
  Spinner,
  StatusBadge,
  type StatusTone,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@moonrake/ui";
import { Plus, Trash, X } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { toast } from "sonner";
import { ProjectAccessPanel } from "@/components/access/project-access-panel";
import { NoAccess } from "@/components/no-access";
import { envLabel } from "@/components/project/env-switcher";
import { ProjectSettingsSlot } from "@/extensions";
import * as api from "@/lib/api";
import { useCan, useGlobalCan } from "@/lib/auth";
import { slug } from "@/lib/slug";
import { RegistryList } from "@/pages/registries/index";

const tabTriggerClasses =
  "-mb-px h-full flex-none px-0.5 text-[13.5px] font-medium group-data-horizontal/tabs:after:h-[2px]";

function envPhaseTone(phase?: api.EnvironmentPhase): StatusTone {
  switch (phase) {
    case "Active":
      return "success";
    case "Pending":
      return "info";
    case "Terminating":
      return "warning";
    default:
      return "neutral";
  }
}

function GeneralTab() {
  const { project = "" } = useParams<{ project: string }>();
  const navigate = useNavigate();
  const projectQuery = useQuery({
    ...api.projects.get(project),
    enabled: !!project,
  });
  const envsQuery = useQuery({
    ...api.environments.list(project),
    enabled: !!project,
  });

  const projectData = projectQuery.data;
  const environments = envsQuery.data ?? [];

  const [draftName, setDraftName] = useState<string | null>(null);
  const currentLabel = projectData?.spec.displayName || projectData?.name || "";
  const displayName = draftName ?? currentLabel;
  const isDirty = !!projectData && displayName.trim() !== currentLabel;
  const canSave = isDirty && !!displayName.trim() && !projectQuery.isLoading;

  const [newEnvDisplay, setNewEnvDisplay] = useState("");
  const [newEnvSlug, setNewEnvSlug] = useState("");
  const [envFormError, setEnvFormError] = useState<string | null>(null);
  const envSlugEditedRef = useRef(false);
  const envSlugInputRef = useRef<HTMLInputElement>(null);

  const existingEnvSlugs = environments.map((e) => e.name);
  const liveEnvSlugConflict = (() => {
    const trimmed = newEnvSlug.trim().toLowerCase();
    if (!trimmed) return null;
    if (existingEnvSlugs.some((s) => s.toLowerCase() === trimmed)) {
      return `Slug "${trimmed}" is already in use — modify the slug to continue`;
    }
    return null;
  })();
  const visibleEnvError = envFormError ?? liveEnvSlugConflict;

  const updateProject = useMutation(api.projects.update);
  const deleteProject = useMutation(api.projects.remove);
  const createEnv = useMutation(api.environments.create);
  const deleteEnv = useMutation(api.environments.remove);
  const can = useCan(project);
  const canGlobal = useGlobalCan();
  const canManageLabels = canGlobal("secretStores.manage");

  const [draftLabels, setDraftLabels] = useState<Array<{
    id: string;
    key: string;
    value: string;
  }> | null>(null);
  const labelIdRef = useRef(1);
  const serverLabelEntries = Object.entries(projectData?.labels ?? {}).sort(
    ([a], [b]) => a.localeCompare(b),
  );
  const labelPairs =
    draftLabels ??
    serverLabelEntries.map(([key, value], idx) => ({
      id: `lbl-${idx}-${key}`,
      key,
      value,
    }));
  const labelsRecord: Record<string, string> = {};
  for (const p of labelPairs) {
    const k = p.key.trim();
    if (k) labelsRecord[k] = p.value.trim();
  }
  const labelsDirty =
    draftLabels !== null &&
    JSON.stringify(
      Object.entries(labelsRecord).sort(([a], [b]) => a.localeCompare(b)),
    ) !== JSON.stringify(serverLabelEntries);

  const handleSaveLabels = () => {
    if (
      !projectData ||
      !canManageLabels ||
      !labelsDirty ||
      updateProject.isPending
    ) {
      return;
    }
    updateProject.mutate(
      { name: projectData.name, labels: labelsRecord },
      {
        onSuccess: () => setDraftLabels(null),
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to update labels",
          ),
      },
    );
  };

  const handleSaveProject = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!projectData || !canSave || updateProject.isPending) {
      return;
    }
    updateProject.mutate(
      { name: projectData.name, displayName: displayName.trim() },
      {
        onSuccess: () => {
          setDraftName(null);
          toast.success("Project updated");
        },
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to update project",
          ),
      },
    );
  };

  const handleCreateEnv = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const displayTrimmed = newEnvDisplay.trim();
    const cleanSlug = newEnvSlug.trim().toLowerCase();
    if (!displayTrimmed && !cleanSlug) {
      setEnvFormError("Environment name is required.");
      return;
    }
    const slugErr = slug.validate({
      value: cleanSlug,
      kind: "environment",
      projectSlug: project,
      existing: existingEnvSlugs,
    });
    if (slugErr) {
      setEnvFormError(slugErr);
      envSlugInputRef.current?.focus();
      return;
    }
    if (!project || createEnv.isPending) return;
    setEnvFormError(null);
    createEnv.mutate(
      {
        project,
        name: cleanSlug,
        displayName: displayTrimmed || undefined,
      },
      {
        onSuccess: () => {
          setNewEnvDisplay("");
          setNewEnvSlug("");
          envSlugEditedRef.current = false;
        },
        onError: (err) => {
          if (slug.isConflictError(err)) {
            envSlugEditedRef.current = true;
            setEnvFormError(
              `Slug "${cleanSlug}" is already in use — modify the slug to continue`,
            );
            envSlugInputRef.current?.focus();
            return;
          }
          const message =
            err instanceof Error ? err.message : "Failed to create environment";
          setEnvFormError(message);
          toast.error(message);
        },
      },
    );
  };

  return (
    <div className="space-y-8">
      <PageSection
        bordered={false}
        title="Project identity"
        description="Name and immutable project slug."
      >
        <SectionCard>
          <form onSubmit={handleSaveProject}>
            <SectionCardContent className="space-y-4">
              {projectQuery.isLoading ? (
                <div className="space-y-4">
                  <div className="space-y-2">
                    <Skeleton className="h-3.5 w-24" />
                    <Skeleton className="h-8 w-full max-w-md" />
                  </div>
                  <div className="space-y-2">
                    <Skeleton className="h-3.5 w-16" />
                    <Skeleton className="h-8 w-full max-w-md" />
                  </div>
                </div>
              ) : (
                <>
                  <Field className="max-w-md">
                    <FieldLabel htmlFor="project-display-name">Name</FieldLabel>
                    <Input
                      id="project-display-name"
                      inputSize="sm"
                      value={displayName}
                      onChange={(e) => setDraftName(e.target.value)}
                      disabled={!can("project.update")}
                    />
                  </Field>
                  <Field className="max-w-md">
                    <FieldLabel htmlFor="project-slug">Slug</FieldLabel>
                    <div className="flex items-center gap-1.5">
                      <Input
                        id="project-slug"
                        inputSize="sm"
                        value={project}
                        readOnly
                        className="font-mono text-muted-foreground"
                      />
                      <CopyButton
                        value={project}
                        variant="outline"
                        size="icon-xs"
                        className="size-8 shrink-0"
                        title="Copy project slug"
                      />
                    </div>
                  </Field>
                </>
              )}
            </SectionCardContent>
            {can("project.update") && (
              <SectionCardFooter>
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  {isDirty && (
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full bg-primary"
                    />
                  )}
                  {isDirty ? "You have unsaved changes." : "All changes saved."}
                </span>
                <Button
                  type="submit"
                  size="sm"
                  isDisabled={!canSave || updateProject.isPending}
                >
                  {updateProject.isPending && <Spinner className="size-3.5" />}
                  Save
                </Button>
              </SectionCardFooter>
            )}
          </form>
        </SectionCard>
      </PageSection>

      {(canManageLabels || serverLabelEntries.length > 0) && (
        <PageSection
          title="Labels"
          description="Cluster-admin labels used to match shared secret stores."
        >
          <SectionCard>
            <SectionCardContent className="space-y-3">
              {labelPairs.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No labels configured.
                </p>
              ) : (
                <div className="max-w-md space-y-1.5">
                  {labelPairs.map((pair) => (
                    <div key={pair.id} className="flex items-center gap-2">
                      <Input
                        inputSize="sm"
                        value={pair.key}
                        disabled={!canManageLabels || updateProject.isPending}
                        placeholder="team"
                        aria-label="Project label key"
                        className="font-mono"
                        onChange={(e) =>
                          setDraftLabels(
                            labelPairs.map((item) =>
                              item.id === pair.id
                                ? { ...item, key: e.target.value }
                                : item,
                            ),
                          )
                        }
                      />
                      <span className="font-mono text-xs text-muted-foreground">
                        =
                      </span>
                      <Input
                        inputSize="sm"
                        value={pair.value}
                        disabled={!canManageLabels || updateProject.isPending}
                        placeholder="payments"
                        aria-label="Project label value"
                        className="font-mono"
                        onChange={(e) =>
                          setDraftLabels(
                            labelPairs.map((item) =>
                              item.id === pair.id
                                ? { ...item, value: e.target.value }
                                : item,
                            ),
                          )
                        }
                      />
                      {canManageLabels && (
                        <button
                          type="button"
                          aria-label="Remove label"
                          disabled={updateProject.isPending}
                          onClick={() =>
                            setDraftLabels(
                              labelPairs.filter((item) => item.id !== pair.id),
                            )
                          }
                          className="cursor-pointer rounded p-1 text-muted-foreground hover:text-destructive"
                        >
                          <X className="size-3.5" weight="regular" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {canManageLabels && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  isDisabled={updateProject.isPending}
                  onPress={() =>
                    setDraftLabels([
                      ...labelPairs,
                      {
                        id: `lbl-new-${labelIdRef.current++}`,
                        key: "",
                        value: "",
                      },
                    ])
                  }
                >
                  <Plus className="size-3" weight="regular" />
                  Add label
                </Button>
              )}
            </SectionCardContent>
            {canManageLabels && (
              <SectionCardFooter>
                <span className="text-xs text-muted-foreground">
                  {labelsDirty
                    ? "You have unsaved changes."
                    : "All changes saved."}
                </span>
                <div className="flex items-center gap-2">
                  {labelsDirty && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      isDisabled={updateProject.isPending}
                      onPress={() => setDraftLabels(null)}
                    >
                      Discard
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    isDisabled={!labelsDirty || updateProject.isPending}
                    onPress={handleSaveLabels}
                    data-testid="project-labels-save"
                  >
                    {updateProject.isPending && (
                      <Spinner className="size-3.5" />
                    )}
                    Save labels
                  </Button>
                </div>
              </SectionCardFooter>
            )}
          </SectionCard>
        </PageSection>
      )}

      <PageSection
        title="Environments"
        badge={
          !envsQuery.isLoading ? (
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {environments.length}
            </span>
          ) : undefined
        }
        description="Isolated deployment targets for your components."
      >
        <SectionCard>
          <SectionCardContent className="p-0">
            {envsQuery.isLoading ? (
              <div className="space-y-2 p-4">
                <Skeleton className="h-11 w-full rounded-md" />
                <Skeleton className="h-11 w-full rounded-md" />
              </div>
            ) : envsQuery.isError ? (
              <div className="p-4">
                <ErrorState
                  compact
                  title="Unable to load environments"
                  error={envsQuery.error}
                  onRetry={() => {
                    void envsQuery.refetch();
                  }}
                />
              </div>
            ) : environments.length === 0 ? (
              <EmptyState
                compact
                title="No environments yet"
                description="Add an environment below to provision an isolated environment."
              />
            ) : (
              <div className="divide-y divide-border">
                {environments.map((env) => {
                  const phase = env.status.phase ?? "Pending";
                  const namespace =
                    env.status.namespace ?? `${project}-${env.name}`;
                  return (
                    <div
                      key={env.name}
                      className="flex items-center justify-between gap-4 px-4 py-3 transition-colors hover:bg-muted/35"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="truncate text-[13.5px] font-medium text-foreground">
                            {envLabel(env)}
                          </p>
                          <StatusBadge
                            variant="plain"
                            tone={envPhaseTone(env.status.phase)}
                            size="sm"
                            dot
                            pulse={
                              phase === "Pending" || phase === "Terminating"
                            }
                          >
                            {phase}
                          </StatusBadge>
                        </div>
                        <p className="truncate font-mono text-xs text-muted-foreground">
                          {namespace}
                        </p>
                      </div>
                      {can("environments.delete") && (
                        <ActionButton
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Delete environment ${env.name}`}
                          className="shrink-0 text-muted-foreground hover:text-destructive"
                          icon={<Trash className="size-3.5" weight="regular" />}
                          onAction={async () => {
                            await deleteEnv.mutateAsync({
                              project,
                              env: env.name,
                            });
                          }}
                          onError={(err) =>
                            toast.error(
                              err instanceof Error
                                ? err.message
                                : `Failed to delete ${env.name}`,
                            )
                          }
                          confirm={{
                            title: `Delete environment "${envLabel(env)}"?`,
                            description: `This will permanently delete environment "${env.name}" (${namespace}) and all of its components.`,
                            confirmLabel: "Delete environment",
                            confirmInput: env.name,
                          }}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </SectionCardContent>
          {can("environments.create") && (
            <SectionCardFooter className="flex-col items-stretch gap-2">
              <form
                onSubmit={handleCreateEnv}
                className="flex flex-col gap-2 sm:flex-row sm:items-center"
              >
                <Input
                  inputSize="sm"
                  placeholder="Staging"
                  value={newEnvDisplay}
                  onChange={(e) => {
                    const next = e.target.value;
                    setNewEnvDisplay(next);
                    if (!envSlugEditedRef.current) {
                      setNewEnvSlug(
                        slug.derive({
                          name: next,
                          kind: "environment",
                          projectSlug: project,
                        }),
                      );
                    }
                    if (envFormError) setEnvFormError(null);
                  }}
                  aria-label="New environment name"
                  className="flex-1"
                />
                <Input
                  ref={envSlugInputRef}
                  inputSize="sm"
                  placeholder="staging"
                  value={newEnvSlug}
                  onChange={(e) => {
                    const next = e.target.value;
                    envSlugEditedRef.current = next.trim().length > 0;
                    setNewEnvSlug(next);
                    if (envFormError) setEnvFormError(null);
                  }}
                  aria-label="New environment slug"
                  aria-invalid={Boolean(visibleEnvError)}
                  className="font-mono sm:max-w-44"
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="outline"
                  isDisabled={
                    (!newEnvDisplay.trim() && !newEnvSlug.trim()) ||
                    Boolean(liveEnvSlugConflict) ||
                    createEnv.isPending
                  }
                >
                  {createEnv.isPending ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <Plus className="size-3.5" weight="regular" />
                  )}
                  Add environment
                </Button>
              </form>
              {visibleEnvError && <FieldError>{visibleEnvError}</FieldError>}
            </SectionCardFooter>
          )}
        </SectionCard>
      </PageSection>

      <ProjectSettingsSlot project={project} />

      {can("project.delete") && (
        <PageSection
          title="Delete project"
          description="Permanently delete this project and all environments."
        >
          <DangerZone
            title="Delete project"
            description="Deletes this project, every environment, and all components."
            action="Delete project"
            onAction={async () => {
              if (!projectData) return;
              await deleteProject.mutateAsync(projectData.name);
              navigate("/");
            }}
            disabled={deleteProject.isPending}
            confirmTitle="Are you absolutely sure?"
            confirmDescription="This will permanently delete this project and cascade-delete all of its environments and components."
            confirmInput={project}
          />
        </PageSection>
      )}
    </div>
  );
}

function RegistriesTab() {
  const { project = "" } = useParams<{ project: string }>();
  const can = useCan(project);
  if (!can("registries.manage")) {
    return (
      <ErrorState
        tone="neutral"
        title="Permission required"
        message="You need the editor role in this project to manage its registries."
      />
    );
  }
  return (
    <RegistryList
      project={project}
      title="Registries"
      description="Container registry credentials scoped to this project's components. Shared registries are managed by admins."
    />
  );
}

function AccessTab() {
  const { project = "" } = useParams<{ project: string }>();
  const can = useCan(project);
  if (!can("access.read")) {
    return (
      <ErrorState
        tone="neutral"
        title="Permission required"
        message="You don't have permission to view access bindings for this project."
      />
    );
  }
  return <ProjectAccessPanel project={project} />;
}

export default function Settings() {
  const { project = "" } = useParams<{ project: string }>();
  const projectQuery = useQuery({
    ...api.projects.get(project),
    enabled: !!project,
  });
  const can = useCan(project);
  const canRegistries = can("registries.manage");
  const canAccess = can("access.read");
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get("tab") ?? "general";
  const activeTab =
    requestedTab === "access" && !canAccess
      ? "general"
      : requestedTab === "registries" && !canRegistries
        ? "general"
        : requestedTab;

  if (projectQuery.isError) {
    return <NoAccess project={project} />;
  }

  return (
    <Tabs
      selectedKey={activeTab}
      className="gap-0"
      onSelectionChange={(tab) => {
        const key = String(tab);
        if (key === "general") {
          searchParams.delete("tab");
        } else {
          searchParams.set("tab", key);
        }
        setSearchParams(searchParams, { replace: true });
      }}
    >
      <PageHeader
        title="Settings"
        description="Identity, environments, registries, and access."
        tabs={
          <TabsList
            variant="line"
            className="gap-6 p-0 group-data-horizontal/tabs:h-10"
          >
            <TabsTrigger id="general" className={tabTriggerClasses}>
              General
            </TabsTrigger>
            {canRegistries && (
              <TabsTrigger id="registries" className={tabTriggerClasses}>
                Registries
              </TabsTrigger>
            )}
            {canAccess && (
              <TabsTrigger
                id="access"
                className={tabTriggerClasses}
                data-testid="project-settings-tab-access"
              >
                Access
              </TabsTrigger>
            )}
          </TabsList>
        }
      />

      <div className="min-w-0 pt-6">
        <TabsContent id="general">
          <GeneralTab />
        </TabsContent>
        {canRegistries && (
          <TabsContent id="registries">
            <RegistriesTab />
          </TabsContent>
        )}
        {canAccess && (
          <TabsContent id="access">
            <AccessTab />
          </TabsContent>
        )}
      </div>
    </Tabs>
  );
}
