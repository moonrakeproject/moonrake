import { Button, EmptyState, ErrorState, Separator } from "@moonrake/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { PlusIcon, ShieldIcon } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { envLabel } from "@/components/project/env-switcher";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { AddBindingDialog } from "./add-binding-dialog";
import { BindingsTable } from "./bindings-table";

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
    for (const name of Object.keys(accessQuery.data?.environmentBindings ?? {})) {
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
    <div className="space-y-8" data-testid="project-access-panel">
      {/* Project-level bindings */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold">Project bindings</h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Bindings at the project level propagate automatically to every
              environment in <span className="font-mono">{project}</span>.
            </p>
          </div>
          {canManage && (
            <Button
              size="sm"
              onPress={() => setDialogTarget({ scope: "project" })}
              data-testid="project-access-add"
            >
              <PlusIcon className="size-3.5" />
              Add binding
            </Button>
          )}
        </div>

        <BindingsTable
          bindings={projectBindings}
          isLoading={accessQuery.isLoading}
          canManage={canManage}
          emptyTitle="No project bindings"
          emptyDescription="Add a project binding to grant access across all environments."
          onDelete={handleDeleteProjectBinding}
        />
      </section>

      <Separator />

      {/* Per-environment bindings */}
      <section className="space-y-4">
        <div>
          <h3 className="text-base font-semibold">Environment bindings</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Inherited bindings come from the project above and cannot be deleted
            here. Add local bindings to grant access to a single environment.
          </p>
        </div>

        {!accessQuery.isLoading && envNames.length === 0 ? (
          <div className="rounded-lg border border-border">
            <EmptyState
              compact
              icon={<ShieldIcon />}
              title="No environments yet"
              description="Create an environment to configure environment-specific access bindings."
            />
          </div>
        ) : (
          <div className="space-y-6">
            {envNames.map((envName) => {
              const envObj = envMap.get(envName);
              const label = envObj ? envLabel(envObj) : envName;
              const bindings = environmentBindings[envName] ?? [];
              return (
                <div
                  key={envName}
                  className="space-y-2.5"
                  data-testid={`env-access-section-${envName}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-baseline gap-2">
                      <h4 className="text-sm font-medium">{label}</h4>
                      <span className="font-mono text-xs text-muted-foreground">
                        {envObj?.status.namespace ?? `${project}-${envName}`}
                      </span>
                    </div>
                    {canManage && (
                      <Button
                        size="xs"
                        variant="outline"
                        onPress={() =>
                          setDialogTarget({ scope: "environment", env: envName })
                        }
                        data-testid={`env-access-add-${envName}`}
                      >
                        <PlusIcon className="size-3" />
                        Add binding
                      </Button>
                    )}
                  </div>

                  <BindingsTable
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
      </section>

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
