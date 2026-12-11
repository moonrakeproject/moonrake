import { useQuery } from "@tanstack/react-query";
import { CaretDown, FolderSimple, Plus } from "@phosphor-icons/react";
import { useState } from "react";
import { useNavigate, useParams } from "react-router";
import { CreateProjectDialog } from "@/components/project/create";
import {
  Button,
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@moonrake/ui";
import * as api from "@/lib/api";
import { useGlobalCan } from "@/lib/auth";

export function ProjectSwitcher() {
  const navigate = useNavigate();
  const { project: projectName } = useParams();
  const { data: projectList = [], isSuccess } = useQuery(api.projects.list());
  const canGlobal = useGlobalCan();
  const canCreate = canGlobal("projects.create");
  const [dialogOpen, setDialogOpen] = useState(false);

  const activeProject = projectList.find((p) => p.name === projectName);

  if (!isSuccess) return null;

  return (
    <>
      <DropdownMenuTrigger>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-1.5 text-[13.5px] font-semibold tracking-[-0.02em] text-foreground hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
        >
          <span>
            {activeProject?.spec.displayName || activeProject?.name || ""}
          </span>
          <CaretDown className="size-2.5 text-muted-foreground/60" weight="bold" />
        </Button>
        <DropdownMenu
          className="min-w-56 rounded-lg"
          placement="bottom start"
          offset={4}
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel className="text-xs text-muted-foreground">
              Projects
            </DropdownMenuLabel>
            {projectList.map((project) => (
              <DropdownMenuItem
                key={project.name}
                textValue={project.spec.displayName || project.name}
                onAction={() => {
                  navigate(`/projects/${project.name}`);
                }}
                className="gap-2 p-2"
              >
                <div className="flex size-6 items-center justify-center rounded-md border">
                  <FolderSimple className="size-3.5 shrink-0" weight="regular" />
                </div>
                {project.spec.displayName || project.name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
          {canCreate && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                textValue="Create project"
                className="gap-2 p-2"
                onAction={() => setDialogOpen(true)}
                data-testid="project-switcher-create"
              >
                <div className="flex size-6 items-center justify-center rounded-md border bg-transparent">
                  <Plus className="size-4" />
                </div>
                <div className="font-medium text-muted-foreground">
                  Create project
                </div>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenu>
      </DropdownMenuTrigger>
      {canCreate && (
        <CreateProjectDialog open={dialogOpen} onOpenChange={setDialogOpen} />
      )}
    </>
  );
}
