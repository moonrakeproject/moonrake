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
  MonoChip,
  PageHeader,
  ScrollArea,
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
import { Plus, Trash } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type * as React from "react";
import { useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { toast } from "sonner";
import { ProjectAccessPanel } from "@/components/access/project-access-panel";
import { NoAccess } from "@/components/no-access";
import { envLabel } from "@/components/project/env-switcher";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { RegistryList } from "@/pages/registries/index";

const ENV_NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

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

interface EditorialSectionArgs {
  eyebrow: string;
  title: string;
  badge?: React.ReactNode;
  description: React.ReactNode;
  bordered?: boolean;
  children: React.ReactNode;
}

function EditorialSection({
  eyebrow,
  title,
  badge,
  description,
  bordered = true,
  children,
}: EditorialSectionArgs) {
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
          {badge}
        </div>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          {description}
        </p>
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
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

  const [newEnvName, setNewEnvName] = useState("");
  const [newEnvDisplay, setNewEnvDisplay] = useState("");
  const [envFormError, setEnvFormError] = useState<string | null>(null);

  const updateProject = useMutation(api.projects.update);
  const deleteProject = useMutation(api.projects.remove);
  const createEnv = useMutation(api.environments.create);
  const deleteEnv = useMutation(api.environments.remove);
  const can = useCan(project);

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
    const slug = newEnvName.trim().toLowerCase();
    if (!slug) {
      setEnvFormError("Environment name is required.");
      return;
    }
    if (!ENV_NAME_RE.test(slug)) {
      setEnvFormError("Use lowercase letters, digits, and hyphens only.");
      return;
    }
    if (!project || createEnv.isPending) return;
    setEnvFormError(null);
    createEnv.mutate(
      {
        project,
        name: slug,
        displayName: newEnvDisplay.trim() || undefined,
      },
      {
        onSuccess: () => {
          setNewEnvName("");
          setNewEnvDisplay("");
          toast.success(`Created environment ${slug}`);
        },
        onError: (err) => {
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
      <EditorialSection
        bordered={false}
        eyebrow="Identity"
        title="Project identity"
        description="The display name appears across the workspace. The project slug is immutable and prefixes every environment namespace."
      >
        <SectionCard>
          <form onSubmit={handleSaveProject}>
            <SectionCardContent className="space-y-5">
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
                    <FieldLabel htmlFor="project-display-name">
                      Display name
                    </FieldLabel>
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
      </EditorialSection>

      <EditorialSection
        eyebrow="Environments"
        title="Deployment targets"
        badge={
          !envsQuery.isLoading ? (
            <MonoChip tone="muted">{environments.length}</MonoChip>
          ) : undefined
        }
        description="Each environment provisions an isolated Kubernetes namespace managed by the operator."
      >
        <SectionCard>
          <SectionCardContent className="p-0">
            {envsQuery.isLoading ? (
              <div className="space-y-2 p-5">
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
                description="Add an environment below to provision a Kubernetes namespace."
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
                      className="flex items-center justify-between gap-4 px-5 py-3.5 transition-colors hover:bg-muted/35"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2.5">
                          <p className="truncate text-[13.5px] font-medium text-foreground">
                            {envLabel(env)}
                          </p>
                          <StatusBadge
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
                            toast.success(`Deleted ${env.name}`);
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
                            description: `This will permanently delete environment "${env.name}" and its Kubernetes namespace (${namespace}).`,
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
                  placeholder="staging"
                  value={newEnvName}
                  onChange={(e) => {
                    setNewEnvName(e.target.value);
                    if (envFormError) setEnvFormError(null);
                  }}
                  aria-label="New environment name"
                  aria-invalid={!!envFormError}
                  className="font-mono sm:max-w-44"
                />
                <Input
                  inputSize="sm"
                  placeholder="Display name (optional)"
                  value={newEnvDisplay}
                  onChange={(e) => setNewEnvDisplay(e.target.value)}
                  aria-label="New environment display name"
                  className="flex-1"
                />
                <Button
                  type="submit"
                  size="sm"
                  isDisabled={!newEnvName.trim() || createEnv.isPending}
                >
                  {createEnv.isPending ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <Plus className="size-3.5" weight="regular" />
                  )}
                  Add environment
                </Button>
              </form>
              {envFormError && <FieldError>{envFormError}</FieldError>}
            </SectionCardFooter>
          )}
        </SectionCard>
      </EditorialSection>

      {can("project.delete") && (
        <EditorialSection
          eyebrow="Danger zone"
          title="Delete project"
          description="Irreversible action. Permanently deletes this project, every environment, and all Kubernetes namespaces owned by it."
        >
          <DangerZone
            title="Delete project"
            description="Permanently delete this project and all of its environments, components, and namespaces."
            action="Delete project"
            onAction={async () => {
              if (!projectData) return;
              await deleteProject.mutateAsync(projectData.name);
              navigate("/");
            }}
            disabled={deleteProject.isPending}
            confirmTitle="Are you absolutely sure?"
            confirmDescription="This will permanently delete this project and cascade-delete all environments, components, and Kubernetes namespaces."
            confirmInput={project}
          />
        </EditorialSection>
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
      description="Image pull secrets for this project's components, stored in its namespace. Shared registries are managed by admins."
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
    <ScrollArea className="h-full">
      <div className="mx-auto max-w-6xl space-y-5 px-4 py-6 sm:px-8 sm:py-8">
        <PageHeader
          eyebrow="Project"
          title="Settings"
          badge={project ? <MonoChip>{project}</MonoChip> : undefined}
          description="Manage project identity, environments, image registries, and access control."
          bordered={false}
        />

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
          <div className="border-b border-border">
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
          </div>

          <div className="min-w-0 pt-8">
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
      </div>
    </ScrollArea>
  );
}
