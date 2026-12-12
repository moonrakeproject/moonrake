import {
  ActionButton,
  Button,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  ErrorState,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  MonoChip,
  PageHeader,
  SectionCard,
  SectionCardContent,
  Skeleton,
  Spinner,
} from "@moonrake/ui";
import { ArrowLeft, Package, Plus, Trash } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type * as React from "react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { useGlobalCan } from "@/lib/auth";
import { type RegistryPreset, registryPresets } from "@/lib/registry-presets";

interface RegistrySectionArgs {
  eyebrow: string;
  title: string;
  badge?: React.ReactNode;
  description: React.ReactNode;
  action?: React.ReactNode;
  bordered?: boolean;
  children: React.ReactNode;
}

function RegistrySection({
  eyebrow,
  title,
  badge,
  description,
  action,
  bordered = true,
  children,
}: RegistrySectionArgs) {
  return (
    <section
      className={
        bordered
          ? "grid grid-cols-1 gap-6 border-t border-border pt-8 lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-12"
          : "grid grid-cols-1 gap-6 lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-12"
      }
    >
      <div className="space-y-1.5">
        <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
          {eyebrow}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[15px] font-medium tracking-[-0.015em] text-foreground">
            {title}
          </h2>
          {badge}
        </div>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          {description}
        </p>
        {action && <div className="pt-2">{action}</div>}
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

export default function GlobalRegistries() {
  const canGlobal = useGlobalCan();
  if (!canGlobal("registries.manage")) {
    return (
      <ErrorState
        tone="neutral"
        title="Access denied"
        message="You don't have permission to manage shared registries."
      />
    );
  }
  return (
    <RegistryList
      title="Registries"
      description="Shared image pull secrets in the operator namespace. Limit one to specific projects when you add it."
    />
  );
}

export interface RegistryListArgs {
  project?: string;
  title?: React.ReactNode;
  description?: string;
}

/**
 * Registry credentials: shared ones, or with project those of one project,
 * stored in its namespace alongside read-only inherited cluster registries.
 */
export function RegistryList({
  project,
  title = "Registries",
  description = "Shared image pull secrets in the operator namespace.",
}: RegistryListArgs) {
  const shared = useQuery({ ...api.registries.list(), enabled: !project });
  const own = useQuery({
    ...api.registries.listForProject(project ?? ""),
    enabled: !!project,
  });
  const available = useQuery({
    ...api.registries.available(project ?? ""),
    enabled: !!project,
  });

  const query = project ? own : shared;
  const { data: registryList, isLoading, isError, error, refetch } = query;
  const [dialogOpen, setDialogOpen] = useState(false);

  const sharedForProject = (available.data ?? []).filter(
    (r) => r.scope === "Cluster",
  );

  const countBadge =
    !isLoading && registryList ? (
      <MonoChip tone="muted">{registryList.length}</MonoChip>
    ) : undefined;

  const addButton = (
    <Button
      size="sm"
      onPress={() => setDialogOpen(true)}
      isDisabled={isLoading}
      data-testid="registry-add-button"
    >
      <Plus className="size-3.5" weight="regular" />
      Add registry
    </Button>
  );

  if (project) {
    return (
      <>
        <div className="space-y-8">
          <RegistrySection
            bordered={false}
            eyebrow="Project"
            title="Project registries"
            badge={countBadge}
            description={
              <>
                Private image pull secrets stored in{" "}
                <span className="font-mono text-foreground/80">{project}</span>
                &apos;s namespace and available only to its components.
              </>
            }
            action={addButton}
          >
            <SectionCard>
              <SectionCardContent className="p-0">
                {isLoading ? (
                  <div className="space-y-2 p-5">
                    {Array.from({ length: 2 }).map((_, i) => (
                      <Skeleton key={i} className="h-12 w-full rounded-md" />
                    ))}
                  </div>
                ) : isError ? (
                  <div className="p-4">
                    <ErrorState
                      compact
                      title="Unable to load registries"
                      error={error}
                      onRetry={() => {
                        void refetch();
                      }}
                    />
                  </div>
                ) : !registryList || registryList.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<Package weight="regular" />}
                    title="No project registries"
                    description="Add credentials here to pull private images for this project."
                    action={
                      <Button
                        size="sm"
                        variant="outline"
                        onPress={() => setDialogOpen(true)}
                      >
                        <Plus className="size-3.5" weight="regular" />
                        Add registry
                      </Button>
                    }
                  />
                ) : (
                  <div className="divide-y divide-border">
                    {registryList.map((reg) => (
                      <RegistryRow
                        key={reg.name}
                        registry={reg}
                        project={project}
                      />
                    ))}
                  </div>
                )}
              </SectionCardContent>
            </SectionCard>
          </RegistrySection>

          <RegistrySection
            eyebrow="Shared"
            title="Cluster registries"
            badge={
              !available.isLoading && !available.isError ? (
                <MonoChip tone="muted">{sharedForProject.length}</MonoChip>
              ) : undefined
            }
            description="Shared pull credentials managed by workspace admins and inherited read-only by this project."
          >
            <SectionCard>
              <SectionCardContent className="p-0">
                {available.isLoading ? (
                  <div className="space-y-2 p-5">
                    <Skeleton className="h-12 w-full rounded-md" />
                    <Skeleton className="h-12 w-full rounded-md" />
                  </div>
                ) : available.isError ? (
                  <div className="p-4">
                    <ErrorState
                      compact
                      title="Unable to load shared registries"
                      error={available.error}
                      onRetry={() => {
                        void available.refetch();
                      }}
                    />
                  </div>
                ) : sharedForProject.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<Package weight="regular" />}
                    title="No cluster registries"
                    description="Workspace admins can configure shared registries accessible to this project."
                  />
                ) : (
                  <div className="divide-y divide-border">
                    {sharedForProject.map((reg) => (
                      <SharedRegistryRow key={reg.name} registry={reg} />
                    ))}
                  </div>
                )}
              </SectionCardContent>
            </SectionCard>
          </RegistrySection>
        </div>

        <AddRegistryDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          project={project}
        />
      </>
    );
  }

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Workspace"
        title={title}
        badge={countBadge}
        description={description}
        actions={addButton}
      />

      <RegistrySection
        bordered={false}
        eyebrow="Shared"
        title="Cluster registries"
        badge={countBadge}
        description="Credentials stored in the operator namespace. Available to every project by default, or restricted to an explicit project list."
      >
        {isLoading ? (
          <SectionCard>
            <SectionCardContent className="space-y-2">
              {Array.from({ length: 3 }).map((_, i) => (
                <Skeleton key={i} className="h-12 w-full rounded-md" />
              ))}
            </SectionCardContent>
          </SectionCard>
        ) : isError ? (
          <ErrorState
            title="Unable to load registries"
            error={error}
            onRetry={() => {
              void refetch();
            }}
          />
        ) : !registryList || registryList.length === 0 ? (
          <SectionCard>
            <SectionCardContent className="p-0">
              <EmptyState
                compact
                icon={<Package weight="regular" />}
                title="No registries configured"
                description="Add container registry credentials to pull private images in your deployments."
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    onPress={() => setDialogOpen(true)}
                  >
                    <Plus className="size-3.5" weight="regular" />
                    Add registry
                  </Button>
                }
              />
            </SectionCardContent>
          </SectionCard>
        ) : (
          <SectionCard>
            <div className="divide-y divide-border">
              {registryList.map((reg) => (
                <RegistryRow key={reg.name} registry={reg} />
              ))}
            </div>
          </SectionCard>
        )}
      </RegistrySection>

      <AddRegistryDialog open={dialogOpen} onOpenChange={setDialogOpen} />
    </div>
  );
}

interface RegistryRowArgs {
  registry: api.Registry;
  project?: string;
}

function RegistryRow({ registry, project }: RegistryRowArgs) {
  const preset = registryPresets.find((p) => p.id === registry.name);
  const Icon = preset?.icon;
  const label = preset?.name ?? registry.name;
  const deleteShared = useMutation(api.registries.remove);
  const deleteOwn = useMutation(api.registries.removeForProject);

  return (
    <div
      className="flex items-center justify-between gap-4 px-5 py-3.5 transition-colors hover:bg-muted/35"
      data-testid="registry-row"
      data-name={registry.name}
    >
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-surface text-muted-foreground [&_svg]:size-4">
          {Icon ? <Icon /> : <Package weight="regular" />}
        </div>
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <p className="truncate text-[13.5px] font-medium text-foreground">
              {label}
            </p>
            {registry.projects && registry.projects.length > 0 && (
              <MonoChip tone="muted">
                only {registry.projects.join(", ")}
              </MonoChip>
            )}
          </div>
          <p className="truncate font-mono text-xs text-muted-foreground">
            {registry.server}
            {registry.username ? ` · ${registry.username}` : ""}
          </p>
        </div>
      </div>

      <ActionButton
        size="icon-xs"
        variant="ghost"
        aria-label={`Delete ${label}`}
        className="shrink-0 text-muted-foreground hover:text-destructive"
        icon={<Trash className="size-3.5" weight="regular" />}
        onAction={async () => {
          if (project) {
            await deleteOwn.mutateAsync({ project, name: registry.name });
          } else {
            await deleteShared.mutateAsync(registry.name);
          }
          toast.success(`Removed ${label}`);
        }}
        onError={(err) =>
          toast.error(
            err instanceof Error ? err.message : `Failed to remove ${label}`,
          )
        }
        data-testid="registry-row-delete"
      />
    </div>
  );
}

interface SharedRegistryRowArgs {
  registry: api.AvailableRegistry;
}

function SharedRegistryRow({ registry }: SharedRegistryRowArgs) {
  const preset = registryPresets.find((p) => p.id === registry.name);
  const Icon = preset?.icon;
  const label = preset?.name ?? registry.name;

  return (
    <div
      className="flex items-center justify-between gap-4 px-5 py-3.5 transition-colors hover:bg-muted/35"
      data-testid="shared-registry-row"
      data-name={registry.name}
    >
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-surface text-muted-foreground [&_svg]:size-4">
          {Icon ? <Icon /> : <Package weight="regular" />}
        </div>
        <div className="min-w-0 space-y-0.5">
          <p className="truncate text-[13.5px] font-medium text-foreground">
            {label}
          </p>
          <p className="truncate font-mono text-xs text-muted-foreground">
            {registry.server}
          </p>
        </div>
      </div>

      <MonoChip tone="muted" className="shrink-0">
        Inherited
      </MonoChip>
    </div>
  );
}

interface AddRegistryDialogArgs {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project?: string;
}

function AddRegistryDialog({
  open,
  onOpenChange,
  project,
}: AddRegistryDialogArgs) {
  const [step, setStep] = useState<string>("picker");
  const preset =
    step !== "picker" ? registryPresets.find((p) => p.id === step) : undefined;

  const handleOpenChange = (v: boolean) => {
    if (v) setStep("picker");
    onOpenChange(v);
  };

  return (
    <Dialog
      isOpen={open}
      onOpenChange={handleOpenChange}
      className={
        preset ? "sm:max-w-md" : "gap-0 overflow-hidden p-0 sm:max-w-md"
      }
    >
      {preset ? (
        <RegistryForm
          preset={preset}
          project={project}
          onBack={() => setStep("picker")}
          onCancel={() => onOpenChange(false)}
          onSuccess={() => onOpenChange(false)}
        />
      ) : (
        <RegistryPicker onSelect={setStep} />
      )}
    </Dialog>
  );
}

interface RegistryPickerArgs {
  onSelect: (id: string) => void;
}

function RegistryPicker({ onSelect }: RegistryPickerArgs) {
  return (
    <Command className="rounded-none border-0">
      <CommandInput placeholder="Search registries..." />
      <CommandList
        renderEmptyState={() => <CommandEmpty>No registry found.</CommandEmpty>}
      >
        <CommandGroup heading="Registries">
          {registryPresets.map((preset) => {
            const Icon = preset.icon;
            return (
              <CommandItem
                key={preset.id}
                textValue={preset.name}
                onAction={() => onSelect(preset.id)}
                data-testid={`registry-preset-${preset.id}`}
              >
                <Icon className="text-muted-foreground" />
                {preset.name}
              </CommandItem>
            );
          })}
        </CommandGroup>
      </CommandList>
    </Command>
  );
}

interface RegistryFormValues {
  customName: string;
  customServer: string;
  username: string;
  password: string;
  projects: string;
}

interface RegistryFormArgs {
  preset: RegistryPreset;
  project?: string;
  onBack: () => void;
  onCancel: () => void;
  onSuccess: () => void;
}

function RegistryForm({
  preset,
  project,
  onBack,
  onCancel,
  onSuccess,
}: RegistryFormArgs) {
  const isCustom = preset.id === "custom";
  const [submitError, setSubmitError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitted },
  } = useForm<RegistryFormValues>({
    defaultValues: {
      customName: "",
      customServer: "",
      username: "",
      password: "",
      projects: "",
    },
    mode: "onSubmit",
    reValidateMode: "onChange",
  });
  const showError = (field: keyof RegistryFormValues): boolean =>
    isSubmitted && !!errors[field];
  const createShared = useMutation(api.registries.create);
  const createOwn = useMutation(api.registries.createForProject);
  const createRegistry = project ? createOwn : createShared;

  const onSubmit = handleSubmit(async (data) => {
    setSubmitError(null);
    const args = {
      name: isCustom ? data.customName.trim().toLowerCase() : preset.id,
      server: isCustom ? data.customServer.trim() : preset.url,
      username: data.username.trim(),
      password: data.password,
    };
    const projects = data.projects
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    try {
      if (project) {
        await createOwn.mutateAsync({ ...args, project });
      } else {
        await createShared.mutateAsync({ ...args, projects });
      }
      toast.success("Registry added");
      onSuccess();
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : "Failed to add registry",
      );
    }
  });

  return (
    <form onSubmit={onSubmit} className="grid gap-4">
      <DialogHeader className="flex-row items-center gap-2 space-y-0">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Back to registry list"
          className="text-muted-foreground hover:text-foreground"
          onPress={onBack}
        >
          <ArrowLeft className="size-4" weight="regular" />
        </Button>
        <DialogTitle>{preset.name}</DialogTitle>
      </DialogHeader>

      <div className="space-y-3.5">
        {submitError && (
          <div
            role="alert"
            className="rounded-md border border-severity-critical/25 bg-severity-critical/[0.06] px-3 py-2 text-xs text-severity-critical-text"
          >
            {submitError}
          </div>
        )}

        {isCustom && (
          <>
            <Field
              data-invalid={showError("customName") && !!errors.customName}
            >
              <FieldLabel htmlFor="registry-name">Secret name</FieldLabel>
              <Input
                id="registry-name"
                inputSize="sm"
                className="font-mono"
                {...register("customName", {
                  required: "Name is required",
                })}
                placeholder="my-registry"
                autoFocus
                data-testid="registry-form-name"
                aria-invalid={showError("customName") && !!errors.customName}
              />
              {showError("customName") && (
                <FieldError errors={[errors.customName]} />
              )}
            </Field>
            <Field
              data-invalid={
                showError("customServer") && !!errors.customServer
              }
            >
              <FieldLabel htmlFor="registry-url">Registry host</FieldLabel>
              <Input
                id="registry-url"
                inputSize="sm"
                {...register("customServer", {
                  required: "Registry host is required",
                })}
                placeholder="registry.example.com"
                className="font-mono"
                data-testid="registry-form-url"
                aria-invalid={
                  showError("customServer") && !!errors.customServer
                }
              />
              {showError("customServer") && (
                <FieldError errors={[errors.customServer]} />
              )}
            </Field>
          </>
        )}
        <Field data-invalid={showError("username") && !!errors.username}>
          <FieldLabel htmlFor="registry-username">Username</FieldLabel>
          <Input
            id="registry-username"
            inputSize="sm"
            {...register("username", { required: "Username is required" })}
            placeholder="username"
            autoFocus={!isCustom}
            data-testid="registry-form-username"
            aria-invalid={showError("username") && !!errors.username}
          />
          {showError("username") && <FieldError errors={[errors.username]} />}
        </Field>
        <Field data-invalid={showError("password") && !!errors.password}>
          <FieldLabel htmlFor="registry-password">Password / Token</FieldLabel>
          <Input
            id="registry-password"
            inputSize="sm"
            {...register("password", {
              required: "Password or token is required",
            })}
            type="password"
            placeholder="••••••••"
            data-testid="registry-form-password"
            aria-invalid={showError("password") && !!errors.password}
          />
          {showError("password") && <FieldError errors={[errors.password]} />}
        </Field>
        {!project && (
          <Field>
            <FieldLabel htmlFor="registry-projects">
              Allowed projects
            </FieldLabel>
            <Input
              id="registry-projects"
              inputSize="sm"
              {...register("projects")}
              placeholder="All projects"
              className="font-mono"
              data-testid="registry-form-projects"
            />
            <FieldDescription>
              Comma separated. Leave empty to let every project use it.
            </FieldDescription>
          </Field>
        )}
      </div>

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onPress={onCancel}
          isDisabled={createRegistry.isPending}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          isDisabled={createRegistry.isPending}
          data-testid="registry-form-submit"
        >
          {createRegistry.isPending ? (
            <>
              <Spinner className="size-3.5" />
              Adding...
            </>
          ) : (
            "Add registry"
          )}
        </Button>
      </DialogFooter>
    </form>
  );
}
