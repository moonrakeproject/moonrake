import {
  Button,
  EmptyState,
  ErrorState,
  MonoChip,
  SectionCard,
  SectionCardHeader,
} from "@moonrake/ui";
import { Plus, Shield } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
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
    <div className="space-y-6" data-testid="project-access-panel">
      {/* Project-level bindings */}
      <SectionCard>
        <SectionCardHeader
          title="Project bindings"
          badge={
            !accessQuery.isLoading ? (
              <MonoChip tone="muted">{projectBindings.length}</MonoChip>
            ) : undefined
          }
          description={
            <>
              Inherited across all environments in{" "}
              <span className="font-mono text-foreground/85">{project}</span>.
            </>
          }
          action={
            canManage ? (
              <Button
                size="xs"
                variant="outline"
                onPress={() => setDialogTarget({ scope: "project" })}
                data-testid="project-access-add"
              >
                <Plus weight="regular" className="size-3" />
                Add binding
              </Button>
            ) : undefined
          }
        />

        <BindingsTable
          embedded
          bindings={projectBindings}
          isLoading={accessQuery.isLoading}
          canManage={canManage}
          emptyTitle="No project bindings"
          emptyDescription="Grants access across all environments."
          onDelete={handleDeleteProjectBinding}
        />
      </SectionCard>

      {/* Per-environment bindings */}
      <div className="space-y-3">
        <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
          Environments
        </div>

        {!accessQuery.isLoading && envNames.length === 0 ? (
          <EmptyState
            framed
            compact
            icon={<Shield weight="regular" />}
            title="No environments yet"
            description="Create an environment to configure local access bindings."
          />
        ) : (
          <div className="space-y-3">
            {envNames.map((envName) => {
              const envObj = envMap.get(envName);
              const label = envObj ? envLabel(envObj) : envName;
              const bindings = environmentBindings[envName] ?? [];
              const namespace =
                envObj?.status.namespace ?? `${project}-${envName}`;

              return (
                <SectionCard
                  key={envName}
                  data-testid={`env-access-section-${envName}`}
                >
                  <SectionCardHeader
                    title={label}
                    badge={
                      <span className="truncate font-mono text-[11px] font-normal text-muted-foreground">
                        {namespace}
                      </span>
                    }
                    action={
                      canManage ? (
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
                      ) : undefined
                    }
                  />

                  <BindingsTable
                    embedded
                    bindings={bindings}
                    isLoading={accessQuery.isLoading}
                    canManage={canManage}
                    showOrigin
                    emptyTitle={`No bindings in ${label}`}
                    emptyDescription="Inherited and local bindings appear here."
                    onDelete={handleDeleteEnvBinding(envName)}
                  />
                </SectionCard>
              );
            })}
          </div>
        )}
      </div>

      <AddBindingDialog
        scope={dialogTarget?.scope ?? "project"}
        project={project}
        env={
          dialogTarget?.scope === "environment" ? dialogTarget.env : undefined
        }
        open={dialogTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDialogTarget(null);
        }}
      />
    </div>
  );
}
