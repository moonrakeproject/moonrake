import {
  Button,
  EmptyState,
  ErrorState,
  PageHeader,
  SearchInput,
  Skeleton,
} from "@moonrake/ui";
import { Cube, Plus } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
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
  const [filterQuery, setFilterQuery] = useState("");
  const canGlobal = useGlobalCan();
  const canCreate = canGlobal("projects.create");

  const projects = useMemo(() => projectList ?? [], [projectList]);
  const hasItems = projects.length > 0;
  const showSearch = projects.length > 5;

  const filteredProjects = useMemo(() => {
    const normalized = filterQuery.trim().toLowerCase();
    if (!showSearch || !normalized) return projects;
    return projects.filter((p) => {
      if (p.name.toLowerCase().includes(normalized)) return true;
      if ((p.spec.displayName ?? "").toLowerCase().includes(normalized)) {
        return true;
      }
      if (
        (p.status.environments ?? []).some((e) =>
          e.toLowerCase().includes(normalized),
        )
      ) {
        return true;
      }
      return false;
    });
  }, [projects, showSearch, filterQuery]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Projects"
        badge={
          !isLoading && projectList ? (
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {projectList.length}
            </span>
          ) : undefined
        }
        description="Environments, components, and shared configuration."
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
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {["sk-1", "sk-2", "sk-3", "sk-4"].map((key) => (
            <Skeleton key={key} className="h-[88px] w-full rounded-lg" />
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
        <div className="space-y-4">
          {showSearch && (
            <SearchInput
              value={filterQuery}
              onValueChange={setFilterQuery}
              placeholder="Filter projects..."
              aria-label="Filter projects"
            />
          )}

          {filteredProjects.length === 0 ? (
            <div className="rounded-lg border border-border bg-card px-4 py-8 text-center">
              <p className="text-[13px] font-medium text-foreground">
                No matches for &ldquo;{filterQuery.trim()}&rdquo;
              </p>
              <Button
                size="xs"
                variant="outline"
                className="mt-3"
                onPress={() => setFilterQuery("")}
              >
                Clear
              </Button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {filteredProjects.map((project) => (
                <ProjectCard
                  key={project.name}
                  name={project.spec.displayName || project.name}
                  slug={project.name}
                  phase={project.status.phase}
                  environments={project.status.environments}
                  href={`/projects/${project.name}`}
                />
              ))}
            </div>
          )}
        </div>
      ) : (
        <EmptyState
          framed
          icon={<Cube weight="regular" />}
          title="No projects yet"
          description={
            <span data-testid="projects-empty">
              {canCreate
                ? "Create your first project to get started."
                : "Ask an admin to grant you project access."}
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
