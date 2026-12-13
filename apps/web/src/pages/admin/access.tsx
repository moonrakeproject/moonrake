import {
  Button,
  EmptyState,
  ErrorState,
  FieldLabel,
  PageHeader,
  PageSection,
  Select,
  Skeleton,
} from "@moonrake/ui";
import { FolderSimple, Plus } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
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
        tone="neutral"
        title="Access denied"
        message="You need permission to view cluster access bindings."
      />
    );
  }

  const clusterBindings = clusterQuery.data?.bindings ?? [];
  const projects = projectsQuery.data ?? [];
  const activeProject =
    pickedProject && projects.some((p) => p.name === pickedProject)
      ? pickedProject
      : (projects[0]?.name ?? "");

  return (
    <div className="space-y-6" data-testid="admin-access-page">
      <PageHeader
        title="Access"
        description="Cluster-wide and project-scoped role bindings."
      />

      <div className="space-y-8">
        <PageSection
          bordered={false}
          title="Cluster-wide bindings"
          badge={
            !clusterQuery.isLoading && !clusterQuery.isError ? (
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {clusterBindings.length}
              </span>
            ) : undefined
          }
          description="Inherited across all projects and environments."
          action={
            canManage ? (
              <Button
                size="sm"
                onPress={() => setDialogOpen(true)}
                data-testid="cluster-access-add"
              >
                <Plus weight="regular" className="size-3.5" />
                Add binding
              </Button>
            ) : undefined
          }
        >
          {clusterQuery.isError ? (
            <ErrorState
              compact
              title="Unable to load cluster bindings"
              error={clusterQuery.error}
              onRetry={() => {
                void clusterQuery.refetch();
              }}
            />
          ) : (
            <BindingsTable
              bindings={clusterBindings}
              isLoading={clusterQuery.isLoading}
              canManage={canManage}
              emptyTitle="No cluster bindings"
              emptyDescription="Add a ClusterRoleBinding to grant cluster-wide access."
              onDelete={handleDeleteClusterBinding}
            />
          )}
        </PageSection>

        <PageSection
          title="Project access"
          description="Inspect and manage project and environment bindings."
          action={
            projectsQuery.isLoading ? (
              <div className="space-y-1.5">
                <Skeleton className="h-3 w-14 rounded" />
                <Skeleton className="h-8 w-full rounded-md" />
              </div>
            ) : projects.length > 0 ? (
              <div className="space-y-1.5">
                <FieldLabel
                  htmlFor="admin-access-project-picker"
                  className="font-mono text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground/80"
                >
                  Project
                </FieldLabel>
                <Select
                  id="admin-access-project-picker"
                  selectSize="sm"
                  value={activeProject}
                  onChange={(e) => setPickedProject(e.target.value)}
                  data-testid="admin-access-project-picker"
                >
                  {projects.map((project) => (
                    <option key={project.name} value={project.name}>
                      {project.spec.displayName
                        ? `${project.spec.displayName} (${project.name})`
                        : project.name}
                    </option>
                  ))}
                </Select>
              </div>
            ) : undefined
          }
        >
          {projectsQuery.isLoading ? (
            <div className="space-y-4">
              <Skeleton className="h-36 w-full rounded-[10px]" />
              <Skeleton className="h-36 w-full rounded-[10px]" />
            </div>
          ) : projectsQuery.isError ? (
            <ErrorState
              title="Unable to load projects"
              error={projectsQuery.error}
              onRetry={() => {
                void projectsQuery.refetch();
              }}
            />
          ) : projects.length === 0 ? (
            <EmptyState
              framed
              compact
              icon={<FolderSimple weight="regular" />}
              title="No projects yet"
              description="Projects will appear here once created."
            />
          ) : activeProject ? (
            <ProjectAccessPanel project={activeProject} />
          ) : null}
        </PageSection>
      </div>

      <AddBindingDialog
        scope="cluster"
        open={dialogOpen}
        onOpenChange={setDialogOpen}
      />
    </div>
  );
}
