import {
  Checkbox,
  Field,
  FieldDescription,
  FieldLabel,
  SegmentedControl,
  Spinner,
} from "@moonrake/ui";
import { FolderSimple, Globe } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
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
      <SegmentedControl
        aria-label="Availability scope"
        value={scope.type}
        disabled={disabled}
        onChange={(nextType) => {
          if (nextType === "Cluster") {
            onChange({ type: "Cluster" });
          } else {
            onChange({ type: "Projects", projects: selectedProjects });
          }
        }}
        options={[
          {
            value: "Cluster",
            label: "Cluster-wide",
            icon: <Globe weight="regular" />,
            testId: "plugin-scope-cluster",
          },
          {
            value: "Projects",
            label: "Specific projects",
            icon: <FolderSimple weight="regular" />,
            testId: "plugin-scope-projects",
          },
        ]}
      />

      <FieldDescription className="text-xs">
        {scope.type === "Cluster"
          ? "Available to all current and future projects across the cluster."
          : "Only the selected projects can create components or view panels from this plugin."}
      </FieldDescription>

      {scope.type === "Projects" && (
        <div
          className="mt-1 max-h-44 overflow-y-auto rounded-lg border border-border bg-surface/70 p-1.5"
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
                  <Checkbox
                    key={proj.name}
                    checked={checked}
                    disabled={disabled}
                    onChange={() => toggleProject(proj.name)}
                    data-testid={`plugin-scope-project-${proj.name}`}
                    containerClassName={cn(
                      "w-full items-center rounded-md px-2 py-1.5 transition-colors hover:bg-muted/50",
                      checked && "bg-muted/40",
                    )}
                    label={
                      <span className="flex min-w-0 items-baseline gap-1.5 text-xs">
                        <span className="truncate font-medium text-foreground">
                          {proj.spec.displayName || proj.name}
                        </span>
                        {proj.spec.displayName && (
                          <span className="truncate font-mono text-[11px] font-normal text-muted-foreground">
                            {proj.name}
                          </span>
                        )}
                      </span>
                    }
                  />
                );
              })}
              {extraProjects.map((name) => {
                const checked = selectedProjects.includes(name);
                return (
                  <Checkbox
                    key={name}
                    checked={checked}
                    disabled={disabled}
                    onChange={() => toggleProject(name)}
                    data-testid={`plugin-scope-project-${name}`}
                    containerClassName={cn(
                      "w-full items-center rounded-md px-2 py-1.5 transition-colors hover:bg-muted/50",
                      checked && "bg-muted/40",
                    )}
                    label={
                      <span className="truncate font-mono text-xs text-foreground">
                        {name}
                      </span>
                    }
                  />
                );
              })}
            </div>
          )}
        </div>
      )}
    </Field>
  );
}
