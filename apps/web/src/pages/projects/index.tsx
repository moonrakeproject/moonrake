import { useQuery } from "@tanstack/react-query";
import { FolderIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { ProjectCard } from "@/components/project/card";
import { CreateProjectDialog } from "@/components/project/create";
import { Button, Skeleton } from "@moonrake/ui";
import * as api from "@/lib/api";
import { useGlobalCan } from "@/lib/auth";

export default function Projects() {
  const { data: projectList, isLoading } = useQuery(api.projects.list());
  const [dialogOpen, setDialogOpen] = useState(false);
  const canGlobal = useGlobalCan();
  const canCreate = canGlobal("projects.create");

  const hasItems = !!projectList && projectList.length > 0;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Projects</h1>
        {canCreate && (isLoading || hasItems) && (
          <Button
            size="sm"
            onPress={() => setDialogOpen(true)}
            isDisabled={isLoading}
            data-testid="project-create-button"
          >
            <PlusIcon />
            New project
          </Button>
        )}
      </div>

      {isLoading ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-[140px] w-full rounded-xl" />
          ))}
        </div>
      ) : hasItems ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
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
        <div className="flex flex-col items-center justify-center py-24 gap-4">
          <div className="flex size-12 items-center justify-center rounded-xl bg-muted">
            <FolderIcon className="size-5 text-muted-foreground" />
          </div>
          <div className="text-center space-y-1">
            <p className="text-sm font-medium">No projects yet</p>
            <p className="text-xs text-muted-foreground" data-testid="projects-empty">
              {canCreate
                ? "Get started by creating your first project."
                : "You don't have access to any project yet. Ask an admin to grant you a role."}
            </p>
          </div>
          {canCreate && (
            <Button
              size="sm"
              onPress={() => setDialogOpen(true)}
              data-testid="project-create-button"
            >
              <PlusIcon />
              Create project
            </Button>
          )}
        </div>
      )}

      <CreateProjectDialog open={dialogOpen} onOpenChange={setDialogOpen} />
    </div>
  );
}
