import { useMutation, useQuery } from "@tanstack/react-query";
import { KeyRoundIcon, LoaderIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";
import { useParams } from "react-router";
import { toast } from "sonner";
import {
  envLabel,
  useActiveEnvironment,
} from "@/components/project/env-switcher";
import { Button, Input, Separator, Skeleton } from "@moonrake/ui";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";

export default function SharedVariables() {
  const { project = "" } = useParams();
  const { data: projectData, isLoading: projLoading } = useQuery({
    ...api.projects.get(project),
    enabled: !!project,
  });
  const { active: activeEnv } = useActiveEnvironment(project);
  const envName = activeEnv?.name ?? "";
  const can = useCan(project, envName);
  const canProject = can("project.update");
  const canEnv = can("environment.update");

  const { data: envSecrets = [] } = useQuery({
    ...api.secrets.list(project, envName),
    enabled: !!project && !!envName && can("secrets.list"),
  });

  const updateProject = useMutation(api.projects.update);
  const updateEnv = useMutation(api.environments.update);
  const upsertSecret = useMutation(api.secrets.upsert);
  const deleteSecret = useMutation(api.secrets.remove);

  const projKeyRef = useRef<HTMLInputElement>(null);
  const envKeyRef = useRef<HTMLInputElement>(null);
  const secNameRef = useRef<HTMLInputElement>(null);

  const [projKey, setProjKey] = useState("");
  const [projVal, setProjVal] = useState("");
  const [envKey, setEnvKey] = useState("");
  const [envVal, setEnvVal] = useState("");

  const [secName, setSecName] = useState("");
  const [secKey, setSecKey] = useState("");
  const [secVal, setSecVal] = useState("");

  const projectVars = projectData?.spec.variables ?? [];
  const envVars = activeEnv?.spec.variables ?? [];

  const addProjectVar = () => {
    const name = projKey.trim();
    if (!name || !project || updateProject.isPending) return;
    const next = [
      ...projectVars.filter((v) => v.name !== name),
      { name, value: projVal },
    ];
    updateProject.mutate(
      { name: project, variables: next },
      {
        onSuccess: () => {
          setProjKey("");
          setProjVal("");
          toast.success("Project variable saved");
          projKeyRef.current?.focus();
        },
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to save variable",
          ),
      },
    );
  };

  const removeProjectVar = (name: string) => {
    if (!project) return;
    updateProject.mutate(
      {
        name: project,
        variables: projectVars.filter((v) => v.name !== name),
      },
      {
        onSuccess: () => toast.success(`Removed ${name}`),
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to remove variable",
          ),
      },
    );
  };

  const addEnvVar = () => {
    const name = envKey.trim();
    if (!name || !project || !envName || updateEnv.isPending) return;
    const next = [
      ...envVars.filter((v) => v.name !== name),
      { name, value: envVal },
    ];
    updateEnv.mutate(
      { project, env: envName, variables: next },
      {
        onSuccess: () => {
          setEnvKey("");
          setEnvVal("");
          toast.success("Environment variable saved");
          envKeyRef.current?.focus();
        },
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to save variable",
          ),
      },
    );
  };

  const removeEnvVar = (name: string) => {
    if (!project || !envName) return;
    updateEnv.mutate(
      {
        project,
        env: envName,
        variables: envVars.filter((v) => v.name !== name),
      },
      {
        onSuccess: () => toast.success(`Removed ${name}`),
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to remove variable",
          ),
      },
    );
  };

  const addSecret = () => {
    const name = secName.trim().toLowerCase();
    const key = secKey.trim();
    if (!name || !key || !secVal || !project || !envName || upsertSecret.isPending)
      return;
    upsertSecret.mutate(
      { project, env: envName, name, data: { [key]: secVal } },
      {
        onSuccess: () => {
          setSecName("");
          setSecKey("");
          setSecVal("");
          toast.success("Secret saved");
          secNameRef.current?.focus();
        },
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to save secret",
          ),
      },
    );
  };

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold">Variables</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Shared plain variables injected into components by the operator, plus
          Kubernetes Secrets for <span className="font-mono">secretRef</span>.
        </p>
      </div>

      {/* Project-wide variables */}
      <section className="space-y-3">
        <div>
          <h2 className="text-base font-semibold">Project variables</h2>
          <p className="text-xs text-muted-foreground">
            Injected into every Component across every Environment of {project}.
          </p>
        </div>

        {projLoading ? (
          <Skeleton className="h-12 w-full" />
        ) : (
          <div className="divide-y rounded-md border text-sm">
            {projectVars.length === 0 ? (
              <p className="px-4 py-3 text-xs text-muted-foreground">
                No project variables set.
              </p>
            ) : (
              projectVars.map((v) => (
                <div
                  key={v.name}
                  className="flex items-center justify-between gap-4 px-4 py-2 hover:bg-muted/40 transition-colors"
                  data-testid="project-var-row"
                >
                  <span className="font-mono text-xs font-medium">{v.name}</span>
                  <span className="font-mono text-xs text-muted-foreground truncate flex-1 text-right">
                    {v.value ?? ""}
                  </span>
                  {canProject && (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Delete project variable ${v.name}`}
                      className="text-muted-foreground hover:text-destructive"
                      onPress={() => removeProjectVar(v.name)}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  )}
                </div>
              ))
            )}
          </div>
        )}

        {canProject && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            addProjectVar();
          }}
          className="flex gap-2"
        >
          <Input
            ref={projKeyRef}
            placeholder="KEY"
            value={projKey}
            onChange={(e) => setProjKey(e.target.value)}
            className="font-mono text-xs max-w-56"
            data-testid="project-var-key"
          />
          <Input
            placeholder="value"
            value={projVal}
            onChange={(e) => setProjVal(e.target.value)}
            className="font-mono text-xs flex-1"
            data-testid="project-var-value"
          />
          <Button
            type="submit"
            size="sm"
            isDisabled={!projKey.trim() || updateProject.isPending}
            data-testid="project-var-add"
          >
            {updateProject.isPending ? (
              <LoaderIcon className="size-3.5 animate-spin" />
            ) : (
              <PlusIcon className="size-3.5" />
            )}
            Add
          </Button>
        </form>
        )}
      </section>

      <Separator />

      {/* Environment variables */}
      {activeEnv && (
        <section className="space-y-3">
          <div>
            <h2 className="text-base font-semibold">
              Environment variables ({envLabel(activeEnv)})
            </h2>
            <p className="text-xs text-muted-foreground">
              Overrides project variables in namespace{" "}
              <span className="font-mono">{activeEnv.status.namespace ?? `${project}-${activeEnv.name}`}</span>.
            </p>
          </div>

          <div className="divide-y rounded-md border text-sm">
            {envVars.length === 0 ? (
              <p className="px-4 py-3 text-xs text-muted-foreground">
                No environment variables set.
              </p>
            ) : (
              envVars.map((v) => (
                <div
                  key={v.name}
                  className="flex items-center justify-between gap-4 px-4 py-2 hover:bg-muted/40 transition-colors"
                >
                  <span className="font-mono text-xs font-medium">{v.name}</span>
                  <span className="font-mono text-xs text-muted-foreground truncate flex-1 text-right">
                    {v.value ?? ""}
                  </span>
                  {canEnv && (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Delete environment variable ${v.name}`}
                      className="text-muted-foreground hover:text-destructive"
                      onPress={() => removeEnvVar(v.name)}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  )}
                </div>
              ))
            )}
          </div>

          {canEnv && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              addEnvVar();
            }}
            className="flex gap-2"
          >
            <Input
              ref={envKeyRef}
              placeholder="KEY"
              value={envKey}
              onChange={(e) => setEnvKey(e.target.value)}
              className="font-mono text-xs max-w-56"
            />
            <Input
              placeholder="value"
              value={envVal}
              onChange={(e) => setEnvVal(e.target.value)}
              className="font-mono text-xs flex-1"
            />
            <Button
              type="submit"
              size="sm"
              variant="outline"
              isDisabled={!envKey.trim() || updateEnv.isPending}
            >
              {updateEnv.isPending ? (
                <LoaderIcon className="size-3.5 animate-spin" />
              ) : (
                <PlusIcon className="size-3.5" />
              )}
              Add
            </Button>
          </form>
          )}
        </section>
      )}

      {/* Environment Secrets */}
      {activeEnv && can("secrets.list") && (
        <>
        <Separator />
        <section className="space-y-3">
          <div>
            <h2 className="text-base font-semibold">
              Secrets ({envLabel(activeEnv)})
            </h2>
            <p className="text-xs text-muted-foreground">
              Write-only Kubernetes Secrets in{" "}
              <span className="font-mono">{activeEnv.status.namespace ?? `${project}-${activeEnv.name}`}</span> that components
              can reference via <span className="font-mono">secretRef</span>.
            </p>
          </div>

          <div className="divide-y rounded-md border text-sm">
            {envSecrets.length === 0 ? (
              <p className="px-4 py-3 text-xs text-muted-foreground">
                No secrets in this environment.
              </p>
            ) : (
              envSecrets.map((s) => (
                <div
                  key={s.name}
                  className="flex items-center justify-between gap-4 px-4 py-2 hover:bg-muted/40 transition-colors"
                >
                  <div className="flex items-center gap-2">
                    <KeyRoundIcon className="size-3.5 text-muted-foreground" />
                    <span className="font-mono text-xs font-medium">
                      {s.name}
                    </span>
                  </div>
                  <span className="font-mono text-xs text-muted-foreground truncate flex-1 text-right">
                    keys: {s.keys.join(", ")}
                  </span>
                  {can("secrets.manage") && (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Delete secret ${s.name}`}
                      className="text-muted-foreground hover:text-destructive"
                      onPress={() =>
                        deleteSecret.mutate(
                          {
                            project,
                            env: envName,
                            name: s.name,
                          },
                          {
                            onSuccess: () => toast.success(`Deleted ${s.name}`),
                            onError: (err) =>
                              toast.error(
                                err instanceof Error
                                  ? err.message
                                  : "Failed to delete secret",
                              ),
                          },
                        )
                      }
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  )}
                </div>
              ))
            )}
          </div>

          {can("secrets.manage") && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              addSecret();
            }}
            className="grid grid-cols-12 gap-2"
          >
            <Input
              ref={secNameRef}
              placeholder="secret-name"
              value={secName}
              onChange={(e) => setSecName(e.target.value)}
              className="col-span-3 font-mono text-xs"
            />
            <Input
              placeholder="KEY"
              value={secKey}
              onChange={(e) => setSecKey(e.target.value)}
              className="col-span-3 font-mono text-xs"
            />
            <Input
              type="password"
              placeholder="secret value"
              value={secVal}
              onChange={(e) => setSecVal(e.target.value)}
              className="col-span-4 font-mono text-xs"
            />
            <Button
              type="submit"
              size="sm"
              variant="outline"
              className="col-span-2"
              isDisabled={
                !secName.trim() ||
                !secKey.trim() ||
                !secVal ||
                upsertSecret.isPending
              }
            >
              {upsertSecret.isPending ? (
                <LoaderIcon className="size-3.5 animate-spin" />
              ) : (
                <PlusIcon className="size-3.5" />
              )}
              Save
            </Button>
          </form>
          )}
        </section>
        </>
      )}
    </div>
  );
}
