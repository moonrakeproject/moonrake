import {
  Button,
  EmptyState,
  ErrorState,
  MonoChip,
  PageHeader,
  Skeleton,
} from "@moonrake/ui";
import { Cube, Plus } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ProjectCard } from "@/components/project/card";
import { CreateProjectDialog } from "@/components/project/create";
import * as api from "@/lib/api";
import { useGlobalCan } from "@/lib/auth";

export default function Projects() {
  const {
    data: projectList,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery(api.projects.list());
  const [dialogOpen, setDialogOpen] = useState(false);
  const canGlobal = useGlobalCan();
  const canCreate = canGlobal("projects.create");

  const hasItems = !!projectList && projectList.length > 0;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Workspace"
        title="Projects"
        badge={
          !isLoading && projectList ? (
            <MonoChip tone="muted">{projectList.length}</MonoChip>
          ) : undefined
        }
        description="Group environments, components, and shared configuration in Kubernetes."
        actions={
          canCreate && (isLoading || hasItems) ? (
            <Button
              size="sm"
              onPress={() => setDialogOpen(true)}
              isDisabled={isLoading}
              data-testid="project-create-button"
            >
              <Plus weight="bold" />
              New project
            </Button>
          ) : undefined
        }
      />

      {isLoading ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-[172px] w-full rounded-[10px]" />
          ))}
        </div>
      ) : isError ? (
        <ErrorState
          title="Unable to load projects"
          error={error}
          onRetry={() => {
            void refetch();
          }}
        />
      ) : hasItems ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {projectList.map((project) => (
            <ProjectCard
              key={project.name}
              name={project.spec.displayName || project.name}
              slug={project.name}
              components={[]}
              href={`/projects/${project.name}`}
            />
          ))}
        </div>
      ) : (
        <EmptyState
          framed
          icon={<Cube weight="regular" />}
          title="No projects yet"
          description={
            <span data-testid="projects-empty">
              {canCreate
                ? "Get started by creating your first project."
                : "You don't have access to any project yet. Ask an admin to grant you a role."}
            </span>
          }
          action={
            canCreate ? (
              <Button
                size="sm"
                onPress={() => setDialogOpen(true)}
                data-testid="project-create-button"
              >
                <Plus weight="bold" />
                Create project
              </Button>
            ) : undefined
          }
        />
      )}

      <CreateProjectDialog open={dialogOpen} onOpenChange={setDialogOpen} />
    </div>
  );
}
