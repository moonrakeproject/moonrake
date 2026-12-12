import { useMutation, useQuery } from "@tanstack/react-query";
import { CaretDown, CircleNotch, Plus, Stack } from "@phosphor-icons/react";
import type * as React from "react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import {
  Navigate,
  Outlet,
  useLocation,
  useNavigate,
  useParams,
} from "react-router";
import { toast } from "sonner";
import {
  Button,
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Field,
  FieldError,
  FieldLabel,
  Input,
} from "@moonrake/ui";
import { NoAccess } from "@/components/no-access";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";

export function envPath(project: string, env: string, page = "components") {
  return `/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(env)}/${page}`;
}

export function useActiveEnvironment(project: string) {
  const { env: current } = useParams();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const {
    data: environments = [],
    isSuccess,
    isFetching,
    isError,
  } = useQuery({
    ...api.environments.list(project),
    enabled: !!project,
  });

  const active = environments.find((e) => e.name === current);

  const setActive = (envName: string) => {
    const page = current ? pathname.split("/").slice(5).join("/") : "";
    navigate(envPath(project, envName, page || "components"));
  };

  return { environments, active, setActive, isSuccess, isFetching, isError };
}

export function EnvironmentRedirect({
  page,
  children,
}: {
  page: string;
  children?: React.ReactNode;
}) {
  const { project = "" } = useParams();
  const { environments, isSuccess, isError } = useActiveEnvironment(project);

  if (isError) return <NoAccess project={project} />;
  if (!isSuccess) return null;
  const first = environments[0];
  if (first) {
    return <Navigate to={envPath(project, first.name, page)} replace />;
  }
  return children;
}

export function EnvironmentGuard() {
  const { project = "" } = useParams();
  const { pathname } = useLocation();
  const { active, isSuccess, isFetching, isError } = useActiveEnvironment(project);

  if (isError) return <NoAccess project={project} />;
  if (!isSuccess) return null;
  if (!active && isFetching) return null;
  if (!active) {
    const page = pathname.split("/")[5] || "components";
    return (
      <Navigate
        to={`/projects/${encodeURIComponent(project)}/${page}`}
        replace
      />
    );
  }
  return <Outlet />;
}

export function envLabel(env: api.Environment): string {
  return env.spec.displayName || env.name;
}

export function EnvironmentSwitcher() {
  const { project = "", env } = useParams();
  const { environments, active, setActive, isSuccess } =
    useActiveEnvironment(project);
  const can = useCan(project);
  const [dialogOpen, setDialogOpen] = useState(false);

  if (!project || !isSuccess) return null;
  if (!env && environments.length > 0) return null;

  return (
    <>
      <span className="text-muted-foreground/30 text-[13px] select-none">
        /
      </span>
      <DropdownMenuTrigger>
        <Button
          variant="ghost"
          size="sm"
          className="h-8 gap-1.5 px-2 text-[13px] font-normal text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.06]"
          data-testid="env-switcher"
        >
          <span>{active ? envLabel(active) : "No environment"}</span>
          <CaretDown
            className="size-2.5 text-muted-foreground/55"
            weight="bold"
          />
        </Button>
        <DropdownMenu
          className="min-w-52 rounded-lg"
          placement="bottom start"
          offset={4}
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel className="text-xs text-muted-foreground">
              Environments
            </DropdownMenuLabel>
            {environments.map((env) => (
              <DropdownMenuItem
                key={env.name}
                textValue={envLabel(env)}
                onAction={() => setActive(env.name)}
                className="gap-2 p-2"
                data-testid={`env-option-${env.name}`}
              >
                <Stack
                  className="size-3.5 shrink-0 text-muted-foreground"
                  weight="regular"
                />
                <span className="flex-1 truncate">
                  {envLabel(env)}
                </span>
                {env.status.phase && (
                  <span className="text-[11px] text-muted-foreground">
                    {env.status.phase}
                  </span>
                )}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
          {can("environments.create") && <DropdownMenuSeparator />}
          {can("environments.create") && (
          <DropdownMenuItem
            textValue="New environment"
            className="gap-2 p-2"
            onAction={() => setDialogOpen(true)}
            data-testid="env-create-open"
          >
            <Plus className="size-3.5" />
            <span className="font-medium text-muted-foreground">
              New environment
            </span>
          </DropdownMenuItem>
          )}
        </DropdownMenu>
      </DropdownMenuTrigger>

      {can("environments.create") && (
        <CreateEnvironmentDialog
          project={project}
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          onCreated={(env) => setActive(env.name)}
        />
      )}
    </>
  );
}

interface EnvFormValues {
  name: string;
  displayName: string;
}

function CreateEnvironmentDialog({
  project,
  open,
  onOpenChange,
  onCreated,
}: {
  project: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (env: api.Environment) => void;
}) {
  const createEnv = useMutation(api.environments.create);
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<EnvFormValues>({
    defaultValues: { name: "", displayName: "" },
  });

  const onSubmit = handleSubmit(async (data) => {
    try {
      const env = await createEnv.mutateAsync({
        project,
        name: data.name.trim().toLowerCase(),
        displayName: data.displayName.trim() || undefined,
      });
      reset();
      onOpenChange(false);
      onCreated(env);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to create environment",
      );
    }
  });

  return (
    <Dialog isOpen={open} onOpenChange={onOpenChange}>
      <form onSubmit={onSubmit}>
        <DialogHeader>
          <DialogTitle>Create environment</DialogTitle>
          <DialogDescription>
            Creates a new isolated Kubernetes namespace ({project}-&lt;name&gt;)
            for your components.
          </DialogDescription>
        </DialogHeader>
        <div className="py-4 space-y-4">
          <Field data-invalid={!!errors.name}>
            <FieldLabel htmlFor="env-name">Name</FieldLabel>
            <Input
              id="env-name"
              {...register("name", {
                required: "Name is required",
                pattern: {
                  value: /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/,
                  message: "Lowercase letters, digits, and hyphens only",
                },
              })}
              placeholder="staging"
              autoFocus
              data-testid="env-name-input"
            />
            {errors.name && <FieldError errors={[errors.name]} />}
          </Field>
          <Field>
            <FieldLabel htmlFor="env-display">Display name</FieldLabel>
            <Input
              id="env-display"
              {...register("displayName")}
              placeholder="Staging (optional)"
            />
          </Field>
        </div>
        <DialogFooter>
          <Button
            type="submit"
            className="w-full"
            isDisabled={createEnv.isPending}
            data-testid="env-create-submit"
          >
            {createEnv.isPending ? (
              <>
                <CircleNotch className="animate-spin" /> Creating...
              </>
            ) : (
              "Create environment"
            )}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
