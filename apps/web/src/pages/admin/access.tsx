import {
  Button,
  EmptyState,
  ErrorState,
  FieldLabel,
  Separator,
} from "@moonrake/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { FolderIcon, PlusIcon } from "lucide-react";
import { useCallback, useState } from "react";
import { AddBindingDialog } from "@/components/access/add-binding-dialog";
import { BindingsTable } from "@/components/access/bindings-table";
import { ProjectAccessPanel } from "@/components/access/project-access-panel";
import * as api from "@/lib/api";
import { useGlobalCan } from "@/lib/auth";

export default function AdminAccess() {
  const canGlobal = useGlobalCan();
  const canRead = canGlobal("admin.access.read");
  const canManage = canGlobal("admin.access.manage");

  const clusterQuery = useQuery({
    ...api.access.listCluster(),
    enabled: canRead,
  });
  const projectsQuery = useQuery({
    ...api.projects.list(),
    enabled: canRead,
  });

  const removeClusterBinding = useMutation(api.access.removeCluster);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [pickedProject, setPickedProject] = useState<string>("");

  const handleDeleteClusterBinding = useCallback(
    async (binding: api.AccessBinding) => {
      await removeClusterBinding.mutateAsync(binding.name);
    },
    [removeClusterBinding],
  );

  if (!canRead) {
    return (
      <ErrorState
        title="Access denied"
        message="You need permission to view cluster access bindings."
      />
    );
  }

  const projects = projectsQuery.data ?? [];
  const activeProject =
    pickedProject && projects.some((p) => p.name === pickedProject)
      ? pickedProject
      : (projects[0]?.name ?? "");

  return (
    <div className="space-y-8" data-testid="admin-access-page">
      <div>
        <h1 className="text-2xl font-semibold">Access</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Manage cluster-wide RBAC bindings and inspect project or environment
          access across the cluster.
        </p>
      </div>

      {/* Cluster-wide bindings */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">Cluster bindings</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              ClusterRoleBindings grant built-in Moonrake roles across all
              projects and environments.
            </p>
          </div>
          {canManage && (
            <Button
              size="sm"
              onPress={() => setDialogOpen(true)}
              data-testid="cluster-access-add"
            >
              <PlusIcon className="size-3.5" />
              Add binding
            </Button>
          )}
        </div>

        {clusterQuery.isError ? (
          <ErrorState
            title="Unable to load cluster bindings"
            error={clusterQuery.error}
            onRetry={() => {
              void clusterQuery.refetch();
            }}
          />
        ) : (
          <BindingsTable
            bindings={clusterQuery.data?.bindings ?? []}
            isLoading={clusterQuery.isLoading}
            canManage={canManage}
            emptyTitle="No cluster bindings"
            emptyDescription="Add a ClusterRoleBinding to grant cluster-wide Moonrake access."
            onDelete={handleDeleteClusterBinding}
          />
        )}
      </section>

      <Separator />

      {/* Project access inspector */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold">Project access</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Select a project to inspect and manage its project and environment
              bindings.
            </p>
          </div>

          {projects.length > 0 && (
            <div className="flex items-center gap-2">
              <FieldLabel
                htmlFor="admin-access-project-picker"
                className="text-xs text-muted-foreground"
              >
                Project
              </FieldLabel>
              <select
                id="admin-access-project-picker"
                value={activeProject}
                onChange={(e) => setPickedProject(e.target.value)}
                data-testid="admin-access-project-picker"
                className="h-8 min-w-48 rounded-lg border border-input bg-transparent px-2.5 text-xs font-medium outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
              >
                {projects.map((project) => (
                  <option key={project.name} value={project.name}>
                    {project.spec.displayName
                      ? `${project.spec.displayName} (${project.name})`
                      : project.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {projectsQuery.isError ? (
          <ErrorState
            title="Unable to load projects"
            error={projectsQuery.error}
            onRetry={() => {
              void projectsQuery.refetch();
            }}
          />
        ) : projects.length === 0 && !projectsQuery.isLoading ? (
          <div className="rounded-lg border border-border">
            <EmptyState
              compact
              icon={<FolderIcon />}
              title="No projects yet"
              description="Projects will appear here once created."
            />
          </div>
        ) : activeProject ? (
          <ProjectAccessPanel project={activeProject} />
        ) : null}
      </section>

      <AddBindingDialog
        scope="cluster"
        open={dialogOpen}
        onOpenChange={setDialogOpen}
      />
    </div>
  );
}
