import { useMutation, useQuery } from "@tanstack/react-query";
import { LoaderIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { toast } from "sonner";
import { ProjectAccessPanel } from "@/components/access/project-access-panel";
import { NoAccess } from "@/components/no-access";
import { envLabel } from "@/components/project/env-switcher";
import {
  Button,
  DangerZone,
  Field,
  FieldLabel,
  Input,
  ScrollArea,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@moonrake/ui";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { RegistryList } from "@/pages/registries/index";

const triggerClasses =
  "after:!hidden data-selected:bg-accent data-selected:text-foreground rounded-md";

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-base font-semibold">{title}</h2>
        {description && (
          <p className="text-xs text-muted-foreground mt-0.5">{description}</p>
        )}
      </div>
      {children}
    </div>
  );
}

function GeneralTab() {
  const { project = "" } = useParams<{ project: string }>();
  const navigate = useNavigate();
  const { data: projectData } = useQuery({
    ...api.projects.get(project),
    enabled: !!project,
  });
  const { data: environments = [] } = useQuery({
    ...api.environments.list(project),
    enabled: !!project,
  });

  const [draftName, setDraftName] = useState<string | null>(null);
  const currentLabel = projectData?.spec.displayName || projectData?.name || "";
  const displayName = draftName ?? currentLabel;

  const updateProject = useMutation(api.projects.update);
  const deleteProject = useMutation(api.projects.remove);
  const deleteEnv = useMutation(api.environments.remove);
  const can = useCan(project);

  return (
    <div className="space-y-8">
      <Section
        title="Project"
        description="Manage your project display name and identity."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (
              !projectData ||
              displayName.trim() === currentLabel ||
              !displayName.trim() ||
              updateProject.isPending
            ) {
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
                    err instanceof Error
                      ? err.message
                      : "Failed to update project",
                  ),
              },
            );
          }}
          className="max-w-sm space-y-3"
        >
          <Field>
            <FieldLabel className="text-xs">Display name</FieldLabel>
            <Input
              value={displayName}
              onChange={(e) => setDraftName(e.target.value)}
              disabled={!can("project.update")}
            />
          </Field>
          {can("project.update") && (
            <Button
              type="submit"
              size="sm"
              isDisabled={
                !projectData ||
                displayName.trim() === currentLabel ||
                !displayName.trim() ||
                updateProject.isPending
              }
            >
              {updateProject.isPending && (
                <LoaderIcon className="size-3.5 animate-spin" />
              )}
              Save
            </Button>
          )}
        </form>
      </Section>

      <Section
        title="Environments"
        description="Each environment maps to a Kubernetes namespace managed by the operator."
      >
        <div className="max-w-lg divide-y rounded-md border text-sm">
          {environments.length === 0 ? (
            <p className="px-4 py-3 text-xs text-muted-foreground">
              No environments.
            </p>
          ) : (
            environments.map((env) => (
              <div
                key={env.name}
                className="flex items-center justify-between gap-4 px-4 py-2 hover:bg-muted/40 transition-colors"
              >
                <div>
                  <p className="text-sm font-medium">
                    {envLabel(env)}
                  </p>
                  <p className="font-mono text-xs text-muted-foreground">
                    {env.name} · {env.status.phase ?? "Pending"}
                  </p>
                </div>
                {can("environments.delete") && (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Delete environment ${env.name}`}
                  className="text-muted-foreground hover:text-destructive"
                  isDisabled={deleteEnv.isPending}
                  onPress={() =>
                    deleteEnv.mutate(
                      { project, env: env.name },
                      {
                        onSuccess: () => toast.success(`Deleted ${env.name}`),
                        onError: (err) =>
                          toast.error(
                            err instanceof Error
                              ? err.message
                              : `Failed to delete ${env.name}`,
                          ),
                      },
                    )
                  }
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
                )}
              </div>
            ))
          )}
        </div>
      </Section>

      {can("project.delete") && (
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
      )}
    </div>
  );
}

function RegistriesTab() {
  const { project = "" } = useParams<{ project: string }>();
  const can = useCan(project);
  if (!can("registries.manage")) {
    return (
      <p className="text-sm text-muted-foreground">
        You need the editor role in this project to manage its registries.
      </p>
    );
  }
  return (
    <RegistryList
      project={project}
      title={<h2 className="text-base font-semibold">Registries</h2>}
      description="Image pull secrets for this project's components, stored in its namespace. Shared registries are managed by admins."
    />
  );
}

function AccessTab() {
  const { project = "" } = useParams<{ project: string }>();
  const can = useCan(project);
  if (!can("access.read")) {
    return (
      <p className="text-sm text-muted-foreground">
        You don&apos;t have permission to view access bindings for this project.
      </p>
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
      orientation="vertical"
      className="gap-8 h-full"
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
      <div className="w-44 shrink-0 p-12">
        <h1 className="text-2xl font-semibold mb-6">Settings</h1>
        <TabsList variant="line">
          <TabsTrigger id="general" className={triggerClasses}>
            General
          </TabsTrigger>
          {canRegistries && (
            <TabsTrigger id="registries" className={triggerClasses}>
              Registries
            </TabsTrigger>
          )}
          {canAccess && (
            <TabsTrigger
              id="access"
              className={triggerClasses}
              data-testid="project-settings-tab-access"
            >
              Access
            </TabsTrigger>
          )}
        </TabsList>
      </div>
      <ScrollArea className="flex-1 min-w-0">
        <div className="pt-26 px-8 pb-8">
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
      </ScrollArea>
    </Tabs>
  );
}
