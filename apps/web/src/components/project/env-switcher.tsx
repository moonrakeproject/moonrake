import { useMutation, useQuery } from "@tanstack/react-query";
import { CaretDown, CircleNotch, Plus, Stack } from "@phosphor-icons/react";
import type * as React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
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
import { slug } from "@/lib/slug";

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
  displayName: string;
  name: string;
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
  const { data: environments = [] } = useQuery({
    ...api.environments.list(project),
    enabled: open && Boolean(project),
  });
  const existingSlugs = useMemo(
    () => environments.map((e) => e.name),
    [environments],
  );
  const slugEditedRef = useRef(false);

  const {
    register,
    control,
    handleSubmit,
    reset,
    setValue,
    setError,
    clearErrors,
    setFocus,
    formState: { errors, isSubmitted },
  } = useForm<EnvFormValues>({
    defaultValues: { displayName: "", name: "" },
    mode: "onSubmit",
    reValidateMode: "onChange",
  });

  const displayName = useWatch({ control, name: "displayName" });
  const currentSlug = useWatch({ control, name: "name" });

  const liveConflictError = useMemo(() => {
    const trimmed = currentSlug.trim().toLowerCase();
    if (!trimmed) return null;
    if (existingSlugs.some((s) => s.toLowerCase() === trimmed)) {
      return `Slug "${trimmed}" is already in use — modify the slug to continue`;
    }
    return null;
  }, [currentSlug, existingSlugs]);

  const slugErrorMessage =
    errors.name?.message ?? (liveConflictError || undefined);
  const showNameError = isSubmitted && !!errors.displayName;
  const showSlugError = Boolean(
    liveConflictError ||
      errors.name?.type === "manual" ||
      (isSubmitted && errors.name),
  );

  useEffect(() => {
    if (open) {
      slugEditedRef.current = false;
      reset();
    }
  }, [open, reset]);

  useEffect(() => {
    if (slugEditedRef.current) return;
    setValue(
      "name",
      slug.derive({
        name: displayName,
        kind: "environment",
        projectSlug: project,
      }),
      { shouldValidate: isSubmitted },
    );
    clearErrors("name");
  }, [displayName, project, setValue, clearErrors, isSubmitted]);

  const slugField = register("name", {
    validate: (value) =>
      slug.validate({
        value: value.trim().toLowerCase(),
        kind: "environment",
        projectSlug: project,
        existing: existingSlugs,
      }) ?? true,
  });

  const onSubmit = handleSubmit(async (data) => {
    const cleanSlug = data.name.trim().toLowerCase();
    try {
      const env = await createEnv.mutateAsync({
        project,
        name: cleanSlug,
        displayName: data.displayName.trim() || undefined,
      });
      slugEditedRef.current = false;
      reset();
      onOpenChange(false);
      onCreated(env);
    } catch (err) {
      if (slug.isConflictError(err)) {
        slugEditedRef.current = true;
        setError("name", {
          type: "manual",
          message: `Slug "${cleanSlug}" is already in use — modify the slug to continue`,
        });
        setFocus("name");
        return;
      }
      toast.error(
        err instanceof Error ? err.message : "Failed to create environment",
      );
    }
  });

  const previewSlug = currentSlug.trim().toLowerCase() || "<slug>";

  return (
    <Dialog isOpen={open} onOpenChange={onOpenChange} className="sm:max-w-md">
      <form onSubmit={onSubmit} className="grid gap-4">
        <DialogHeader>
          <DialogTitle>Create environment</DialogTitle>
          <DialogDescription>
            Creates an isolated environment (
            <span className="font-mono">
              {project}-{previewSlug}
            </span>
            ) for your components.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <Field data-invalid={showNameError}>
            <FieldLabel htmlFor="env-name">Name</FieldLabel>
            <Input
              id="env-name"
              inputSize="sm"
              {...register("displayName", {
                required: "Name is required",
                maxLength: { value: 63, message: "At most 63 characters" },
              })}
              placeholder="Staging"
              autoFocus
              data-testid="env-name-input"
              aria-invalid={showNameError}
            />
            {showNameError && <FieldError errors={[errors.displayName]} />}
          </Field>
          <Field data-invalid={showSlugError}>
            <FieldLabel htmlFor="env-slug">Slug</FieldLabel>
            <Input
              id="env-slug"
              inputSize="sm"
              {...slugField}
              onChange={(e) => {
                slugEditedRef.current = e.target.value.trim().length > 0;
                slugField.onChange(e);
              }}
              placeholder="staging"
              className="font-mono"
              data-testid="env-slug-input"
              aria-invalid={showSlugError}
            />
            {showSlugError && slugErrorMessage && (
              <FieldError>{slugErrorMessage}</FieldError>
            )}
          </Field>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onPress={() => onOpenChange(false)}
            isDisabled={createEnv.isPending}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            isDisabled={createEnv.isPending || Boolean(liveConflictError)}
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
