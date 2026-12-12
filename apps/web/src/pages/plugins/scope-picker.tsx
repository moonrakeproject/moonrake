import { Field, FieldDescription, FieldLabel, Spinner } from "@moonrake/ui";
import { useQuery } from "@tanstack/react-query";
import { GlobeIcon, FolderIcon } from "lucide-react";
import * as api from "@/lib/api";
import { cn } from "@/lib/utils";

export interface ScopePickerArgs {
  scope: api.PluginScope;
  onChange: (scope: api.PluginScope) => void;
  disabled?: boolean;
}

export function ScopePicker({
  scope,
  onChange,
  disabled = false,
}: ScopePickerArgs) {
  const projectsQuery = useQuery(api.projects.list());
  const projects = projectsQuery.data ?? [];
  const selectedProjects = scope.projects ?? [];

  // Preserve any already-selected project names even if not in the fetched list.
  const extraProjects = selectedProjects.filter(
    (name) => !projects.some((p) => p.name === name),
  );

  const toggleProject = (projectName: string) => {
    const exists = selectedProjects.includes(projectName);
    const next = exists
      ? selectedProjects.filter((name) => name !== projectName)
      : [...selectedProjects, projectName];
    onChange({ type: "Projects", projects: next });
  };

  return (
    <Field>
      <FieldLabel className="text-xs">Availability scope</FieldLabel>
      <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-border bg-muted/40 p-1">
        <button
          type="button"
          disabled={disabled}
          onClick={() => onChange({ type: "Cluster" })}
          data-testid="plugin-scope-cluster"
          className={cn(
            "inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-50",
            scope.type === "Cluster"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <GlobeIcon className="size-3.5" />
          Cluster-wide
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() =>
            onChange({ type: "Projects", projects: selectedProjects })
          }
          data-testid="plugin-scope-projects"
          className={cn(
            "inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-50",
            scope.type === "Projects"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <FolderIcon className="size-3.5" />
          Specific projects
        </button>
      </div>

      <FieldDescription className="text-xs">
        {scope.type === "Cluster"
          ? "Available to all current and future projects across the cluster."
          : "Only the selected projects can create components or view panels from this plugin."}
      </FieldDescription>

      {scope.type === "Projects" && (
        <div
          className="mt-1 max-h-44 overflow-y-auto rounded-lg border border-border bg-card p-1.5"
          data-testid="plugin-scope-project-list"
        >
          {projectsQuery.isLoading ? (
            <div className="flex items-center justify-center gap-2 py-4 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              Loading projects...
            </div>
          ) : projectsQuery.isError ? (
            <div className="px-2 py-3 text-xs text-destructive">
              Failed to load projects.
            </div>
          ) : projects.length === 0 && extraProjects.length === 0 ? (
            <div className="px-2 py-3 text-center text-xs text-muted-foreground">
              No projects available yet.
            </div>
          ) : (
            <div className="space-y-0.5">
              {projects.map((proj) => {
                const checked = selectedProjects.includes(proj.name);
                return (
                  <label
                    key={proj.name}
                    className={cn(
                      "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-muted/60",
                      checked && "bg-muted/40",
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled}
                      onChange={() => toggleProject(proj.name)}
                      data-testid={`plugin-scope-project-${proj.name}`}
                      className="size-3.5 cursor-pointer rounded border-border accent-primary"
                    />
                    <span className="truncate font-medium text-foreground">
                      {proj.spec.displayName || proj.name}
                    </span>
                    {proj.spec.displayName && (
                      <span className="truncate font-mono text-[11px] text-muted-foreground">
                        {proj.name}
                      </span>
                    )}
                  </label>
                );
              })}
              {extraProjects.map((name) => {
                const checked = selectedProjects.includes(name);
                return (
                  <label
                    key={name}
                    className={cn(
                      "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-muted/60",
                      checked && "bg-muted/40",
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled}
                      onChange={() => toggleProject(name)}
                      data-testid={`plugin-scope-project-${name}`}
                      className="size-3.5 cursor-pointer rounded border-border accent-primary"
                    />
                    <span className="truncate font-mono text-foreground">
                      {name}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      )}
    </Field>
  );
}
