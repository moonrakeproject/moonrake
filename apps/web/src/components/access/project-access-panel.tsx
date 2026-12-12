import { Button, EmptyState, ErrorState } from "@moonrake/ui";
import { Plus, Shield } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { envLabel } from "@/components/project/env-switcher";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { AddBindingDialog } from "./add-binding-dialog";
import { BindingsTable } from "./bindings-table";

const SURFACE_CLASS =
  "overflow-hidden rounded-[10px] border border-border bg-card shadow-[0_1px_2px_rgba(14,22,23,0.03)] dark:shadow-[0_2px_10px_-4px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.04)]";

export interface ProjectAccessPanelArgs {
  project: string;
}

export function ProjectAccessPanel({ project }: ProjectAccessPanelArgs) {
  const can = useCan(project);
  const canManage = can("access.manage");

  const accessQuery = useQuery({
    ...api.access.listProject(project),
    enabled: !!project,
  });

  const envsQuery = useQuery({
    ...api.environments.list(project),
    enabled: !!project,
  });

  const removeProjectBinding = useMutation(api.access.removeProject);
  const removeEnvBinding = useMutation(api.access.removeEnvironment);

  const [dialogTarget, setDialogTarget] = useState<
    { scope: "project" } | { scope: "environment"; env: string } | null
  >(null);

  const envMap = useMemo(() => {
    const map = new Map<string, api.Environment>();
    for (const env of envsQuery.data ?? []) {
      map.set(env.name, env);
    }
    return map;
  }, [envsQuery.data]);

  const envNames = useMemo(() => {
    const names = new Set<string>();
    for (const env of envsQuery.data ?? []) {
      names.add(env.name);
    }
    for (const name of Object.keys(
      accessQuery.data?.environmentBindings ?? {},
    )) {
      names.add(name);
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [envsQuery.data, accessQuery.data]);

  const handleDeleteProjectBinding = useCallback(
    async (binding: api.AccessBinding) => {
      await removeProjectBinding.mutateAsync({ project, name: binding.name });
    },
    [project, removeProjectBinding],
  );

  const handleDeleteEnvBinding = useCallback(
    (env: string) => async (binding: api.AccessBinding) => {
      await removeEnvBinding.mutateAsync({ project, env, name: binding.name });
    },
    [project, removeEnvBinding],
  );

  if (accessQuery.isError) {
    return (
      <ErrorState
        title="Unable to load project access"
        error={accessQuery.error}
        onRetry={() => {
          void accessQuery.refetch();
        }}
      />
    );
  }

  const projectBindings = accessQuery.data?.projectBindings ?? [];
  const environmentBindings = accessQuery.data?.environmentBindings ?? {};

  return (
    <div className="space-y-7" data-testid="project-access-panel">
      {/* Project-level bindings */}
      <div className={SURFACE_CLASS}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-2">
              <h3 className="text-[13.5px] font-medium tracking-[-0.012em] text-foreground">
                Project bindings
              </h3>
              {!accessQuery.isLoading && (
                <span className="font-mono text-[11px] text-muted-foreground">
                  {projectBindings.length}
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              Propagates automatically to every environment in{" "}
              <span className="font-mono text-foreground">{project}</span>.
            </p>
          </div>
          {canManage && (
            <Button
              size="sm"
              onPress={() => setDialogTarget({ scope: "project" })}
              data-testid="project-access-add"
            >
              <Plus weight="regular" className="size-3.5" />
              Add binding
            </Button>
          )}
        </div>

        <BindingsTable
          embedded
          bindings={projectBindings}
          isLoading={accessQuery.isLoading}
          canManage={canManage}
          emptyTitle="No project bindings"
          emptyDescription="Add a project binding to grant access across all environments."
          onDelete={handleDeleteProjectBinding}
        />
      </div>

      {/* Per-environment bindings */}
      <div className="space-y-3.5">
        <div className="space-y-0.5">
          <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
            Environments
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Inherited bindings come from the project above. Add local bindings
            to grant access to a single environment.
          </p>
        </div>

        {!accessQuery.isLoading && envNames.length === 0 ? (
          <EmptyState
            framed
            compact
            icon={<Shield weight="regular" />}
            title="No environments yet"
            description="Create an environment to configure environment-specific access bindings."
          />
        ) : (
          <div className="space-y-3.5">
            {envNames.map((envName) => {
              const envObj = envMap.get(envName);
              const label = envObj ? envLabel(envObj) : envName;
              const bindings = environmentBindings[envName] ?? [];
              const namespace =
                envObj?.status.namespace ?? `${project}-${envName}`;

              return (
                <div
                  key={envName}
                  className={SURFACE_CLASS}
                  data-testid={`env-access-section-${envName}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-2.5">
                    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                      <h4 className="text-[13.5px] font-medium tracking-[-0.012em] text-foreground">
                        {label}
                      </h4>
                      <span className="truncate font-mono text-[11.5px] text-muted-foreground">
                        {namespace}
                      </span>
                    </div>
                    {canManage && (
                      <Button
                        size="xs"
                        variant="outline"
                        onPress={() =>
                          setDialogTarget({
                            scope: "environment",
                            env: envName,
                          })
                        }
                        data-testid={`env-access-add-${envName}`}
                      >
                        <Plus weight="regular" className="size-3" />
                        Add binding
                      </Button>
                    )}
                  </div>

                  <BindingsTable
                    embedded
                    bindings={bindings}
                    isLoading={accessQuery.isLoading}
                    canManage={canManage}
                    showOrigin
                    emptyTitle={`No bindings in ${label}`}
                    emptyDescription="Project bindings and environment-local bindings appear here."
                    onDelete={handleDeleteEnvBinding(envName)}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>

      <AddBindingDialog
        scope={dialogTarget?.scope ?? "project"}
        project={project}
        env={dialogTarget?.scope === "environment" ? dialogTarget.env : undefined}
        open={dialogTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDialogTarget(null);
        }}
      />
    </div>
  );
}
