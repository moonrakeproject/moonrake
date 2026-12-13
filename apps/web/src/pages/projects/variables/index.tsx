import { ErrorState, PageHeader } from "@moonrake/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useParams } from "react-router";
import { toast } from "sonner";
import { changesetUtils } from "@/components/changeset";
import {
  envLabel,
  useActiveEnvironment,
} from "@/components/project/env-switcher";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { variablesEnv } from "./env-format";
import { UnifiedVariablesView, type VariableScope } from "./unified-view";

export default function SharedVariables() {
  const { project = "" } = useParams();
  const projectQuery = useQuery({
    ...api.projects.get(project),
    enabled: !!project,
  });
  const {
    active: activeEnv,
    isSuccess: envSuccess,
    isFetching: envFetching,
  } = useActiveEnvironment(project);
  const envName = activeEnv?.name ?? "";
  const can = useCan(project, envName);
  const canProject = can("project.update");
  const canEnv = can("environment.update");
  const canListProjectSecrets = can("project.secrets.list");
  const canManageProjectSecrets = can("project.secrets.manage");
  const canListEnvSecrets = can("secrets.list");
  const canManageEnvSecrets = can("secrets.manage");
  const canReadChangesets = can("changesets.read");
  const canStage = Boolean(envName) && can("changesets.write");

  const projectSecretsQuery = useQuery({
    ...api.secrets.listProject(project),
    enabled: !!project && canListProjectSecrets,
  });
  const envSecretsQuery = useQuery({
    ...api.secrets.list(project, envName),
    enabled: !!project && !!envName && canListEnvSecrets,
  });
  const sharedSecretsQuery = useQuery({
    ...api.secrets.listShared(project, envName),
    enabled: !!project && !!envName && canListEnvSecrets,
  });
  const changesetQuery = useQuery({
    ...api.changesets.get(project, envName),
    enabled: !!project && !!envName && canReadChangesets,
  });

  const updateProject = useMutation(api.projects.update);
  const updateEnv = useMutation(api.environments.update);
  const upsertProjectSecrets = useMutation(api.secrets.upsertProject);
  const deleteProjectSecret = useMutation(api.secrets.removeProjectKey);
  const upsertEnvSecrets = useMutation(api.secrets.upsert);
  const deleteEnvSecret = useMutation(api.secrets.remove);
  const stageChange = useMutation(api.changesets.stage);
  const discardChange = useMutation(api.changesets.discardChange);

  const projectVars = projectQuery.data?.spec.variables ?? [];
  const liveEnvVars = useMemo(
    () => activeEnv?.spec.variables ?? [],
    [activeEnv?.spec.variables],
  );
  const projectSecrets = useMemo(
    () => projectSecretsQuery.data ?? [],
    [projectSecretsQuery.data],
  );
  const liveEnvSecrets = useMemo(
    () => envSecretsQuery.data ?? [],
    [envSecretsQuery.data],
  );
  const sharedSecrets = useMemo(
    () => sharedSecretsQuery.data ?? [],
    [sharedSecretsQuery.data],
  );
  const liveEnvSecretKeys = useMemo(
    () => new Set(liveEnvSecrets.map((s) => s.key)),
    [liveEnvSecrets],
  );
  const stagedChanges = useMemo(
    () => changesetQuery.data?.changes ?? [],
    [changesetQuery.data?.changes],
  );
  const mergedEnvVars = useMemo(
    () =>
      changesetUtils.mergeEnvironmentVariables({
        live: liveEnvVars,
        changes: stagedChanges,
        envName,
      }),
    [liveEnvVars, stagedChanges, envName],
  );
  const envVarRows = mergedEnvVars.rows;
  const effectiveEnvVars = mergedEnvVars.effective;
  const mergedEnvSecretRows = useMemo(
    () =>
      changesetUtils.mergeSecrets({
        live: liveEnvSecrets,
        changes: stagedChanges,
      }),
    [liveEnvSecrets, stagedChanges],
  );

  const envBusy =
    updateEnv.isPending || stageChange.isPending || discardChange.isPending;
  const secretBusy =
    upsertProjectSecrets.isPending ||
    deleteProjectSecret.isPending ||
    upsertEnvSecrets.isPending ||
    deleteEnvSecret.isPending ||
    stageChange.isPending;

  const shouldDiscardStagedEnv = (nextVars: api.EnvVar[]): boolean => {
    const existing = mergedEnvVars.stagedChange;
    if (!existing) return false;
    const hasOtherPatchFields = Object.keys(existing.patch ?? {}).some(
      (k) => k !== "variables",
    );
    return (
      !hasOtherPatchFields && changesetUtils.envVarsEqual(nextVars, liveEnvVars)
    );
  };

  const saveEnvVarsList = async (next: api.EnvVar[]): Promise<boolean> => {
    if (!project || !envName || envBusy) return false;
    try {
      if (canStage) {
        if (shouldDiscardStagedEnv(next)) {
          await discardChange.mutateAsync({
            project,
            env: envName,
            kind: "environment",
            name: mergedEnvVars.stagedChange?.name ?? envName,
          });
        } else {
          await stageChange.mutateAsync({
            project,
            env: envName,
            kind: "environment",
            name: envName,
            operation: "update",
            patch: { variables: next },
          });
        }
      } else {
        await updateEnv.mutateAsync({ project, env: envName, variables: next });
      }
      return true;
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to save variables",
      );
      return false;
    }
  };

  const handleSaveVariable = async ({
    scope,
    name,
    value,
  }: {
    scope: VariableScope;
    name: string;
    value: string;
  }): Promise<boolean> => {
    if (scope === "project") {
      if (!project || updateProject.isPending) return false;
      const next = [
        ...projectVars.filter((v) => v.name !== name),
        { name, value },
      ];
      try {
        await updateProject.mutateAsync({ name: project, variables: next });
        return true;
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Failed to save variable",
        );
        return false;
      }
    }
    const next = [
      ...effectiveEnvVars.filter((v) => v.name !== name),
      { name, value },
    ];
    return saveEnvVarsList(next);
  };

  const handleSaveVariables = async ({
    scope,
    variables,
  }: {
    scope: VariableScope;
    variables: api.EnvVar[];
  }): Promise<boolean> => {
    if (variables.length === 0) return false;

    if (scope === "project") {
      if (!project || updateProject.isPending) return false;
      const next = variablesEnv.upsertEnvVars({
        current: projectVars,
        incoming: variables,
      });
      try {
        await updateProject.mutateAsync({ name: project, variables: next });
        return true;
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Failed to save variables",
        );
        return false;
      }
    }

    const next = variablesEnv.upsertEnvVars({
      current: effectiveEnvVars,
      incoming: variables,
    });
    return saveEnvVarsList(next);
  };

  const handleRemoveVariable = ({
    scope,
    name,
  }: {
    scope: VariableScope;
    name: string;
  }) => {
    if (scope === "project") {
      if (!project) return;
      updateProject.mutate(
        {
          name: project,
          variables: projectVars.filter((v) => v.name !== name),
        },
        {
          onError: (err) =>
            toast.error(
              err instanceof Error ? err.message : "Failed to remove variable",
            ),
        },
      );
      return;
    }

    if (!project || !envName || envBusy) return;
    const next = effectiveEnvVars.filter((v) => v.name !== name);
    void saveEnvVarsList(next);
  };

  const handleSaveSecrets = async ({
    scope,
    values,
  }: {
    scope: VariableScope;
    values: Record<string, string>;
  }): Promise<boolean> => {
    const entries = Object.entries(values);
    if (entries.length === 0 || !project || secretBusy) return false;

    try {
      if (scope === "project") {
        await upsertProjectSecrets.mutateAsync({ project, values });
        return true;
      }
      if (!envName) return false;
      if (canStage) {
        for (const [key, secretValue] of entries) {
          await stageChange.mutateAsync({
            project,
            env: envName,
            kind: "secret",
            name: key,
            operation: liveEnvSecretKeys.has(key) ? "update" : "create",
            secretValue,
          });
        }
      } else {
        await upsertEnvSecrets.mutateAsync({ project, env: envName, values });
      }
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save secret");
      return false;
    }
  };

  const handleRemoveSecret = ({
    scope,
    key,
  }: {
    scope: VariableScope;
    key: string;
  }) => {
    if (!project || secretBusy) return;
    if (scope === "project") {
      deleteProjectSecret.mutate(
        { project, key },
        {
          onError: (err) =>
            toast.error(
              err instanceof Error ? err.message : "Failed to delete secret",
            ),
        },
      );
      return;
    }
    if (!envName) return;
    if (canStage) {
      stageChange.mutate(
        {
          project,
          env: envName,
          kind: "secret",
          name: key,
          operation: "delete",
        },
        {
          onError: (err) =>
            toast.error(
              err instanceof Error ? err.message : "Failed to remove secret",
            ),
        },
      );
      return;
    }
    deleteEnvSecret.mutate(
      { project, env: envName, key },
      {
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to delete secret",
          ),
      },
    );
  };

  const envLoading = !envSuccess && envFetching;
  const activeEnvLabel = activeEnv ? envLabel(activeEnv) : "";
  const secretsError = envSecretsQuery.error ?? projectSecretsQuery.error;

  return (
    <div className="space-y-6">
      {projectQuery.isError ? (
        <>
          <PageHeader
            title="Variables & Secrets"
            description="Shared environment variables and write-only secrets."
          />
          <ErrorState
            title="Unable to load variables"
            error={projectQuery.error}
            onRetry={() => {
              void projectQuery.refetch();
            }}
          />
        </>
      ) : (
        <UnifiedVariablesView
          activeEnvLabel={activeEnvLabel}
          hasActiveEnv={Boolean(activeEnv)}
          canProject={canProject}
          canEnv={canEnv}
          canListProjectSecrets={canListProjectSecrets}
          canManageProjectSecrets={canManageProjectSecrets}
          canListEnvSecrets={canListEnvSecrets}
          canManageEnvSecrets={canManageEnvSecrets}
          projectLoading={projectQuery.isLoading}
          envLoading={envLoading}
          secretsLoading={
            envSecretsQuery.isLoading ||
            projectSecretsQuery.isLoading ||
            sharedSecretsQuery.isLoading
          }
          secretsError={secretsError}
          onRetrySecrets={() => {
            void envSecretsQuery.refetch();
            void projectSecretsQuery.refetch();
            void sharedSecretsQuery.refetch();
          }}
          projectVars={projectVars}
          effectiveEnvVars={effectiveEnvVars}
          envVarRows={envVarRows}
          projectSecrets={projectSecrets}
          envSecretRows={mergedEnvSecretRows}
          sharedSecrets={sharedSecrets}
          projectBusy={updateProject.isPending}
          envBusy={envBusy}
          secretBusy={secretBusy}
          onSaveVariable={handleSaveVariable}
          onSaveVariables={handleSaveVariables}
          onRemoveVariable={handleRemoveVariable}
          onSaveSecrets={handleSaveSecrets}
          onRemoveSecret={handleRemoveSecret}
        />
      )}
    </div>
  );
}
