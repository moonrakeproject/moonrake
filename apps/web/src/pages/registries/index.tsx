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
  PageHeader,
  PageSection,
  SearchInput,
  SectionCard,
  Skeleton,
  Spinner,
} from "@moonrake/ui";
import {
  ArrowLeft,
  FolderSimple,
  Globe,
  Package,
  Plus,
  Trash,
} from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type * as React from "react";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { useGlobalCan } from "@/lib/auth";
import { type RegistryPreset, registryPresets } from "@/lib/registry-presets";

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
      description="Shared container registry credentials."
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
 * scoped to this project alongside read-only inherited cluster registries.
 */
export function RegistryList({
  project,
  title = "Registries",
  description = "Shared container registry credentials.",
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
  const [filterQuery, setFilterQuery] = useState("");

  const registries = useMemo(() => registryList ?? [], [registryList]);
  const showSearch = !project && registries.length > 5;

  const filteredRegistries = useMemo(() => {
    if (!showSearch) return registries;
    const normalized = filterQuery.trim().toLowerCase();
    if (!normalized) return registries;
    return registries.filter((reg) => {
      const preset = registryPresets.find((p) => p.id === reg.name);
      if (reg.name.toLowerCase().includes(normalized)) return true;
      if (preset?.name.toLowerCase().includes(normalized)) return true;
      if (reg.server.toLowerCase().includes(normalized)) return true;
      if (reg.username.toLowerCase().includes(normalized)) return true;
      if (
        (reg.projects ?? []).some((p) => p.toLowerCase().includes(normalized))
      ) {
        return true;
      }
      if (
        (!reg.projects || reg.projects.length === 0) &&
        "all projects cluster".includes(normalized)
      ) {
        return true;
      }
      return false;
    });
  }, [registries, showSearch, filterQuery]);

  const sharedForProject = (available.data ?? []).filter(
    (r) => r.scope === "Cluster",
  );

  const countBadge =
    !isLoading && registryList ? (
      <span className="font-mono text-xs text-muted-foreground tabular-nums">
        {registryList.length}
      </span>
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
          <PageSection
            bordered={false}
            title="Project registries"
            badge={countBadge}
            description={
              <>
                Private credentials scoped to{" "}
                <span className="font-mono text-foreground/80">{project}</span>.
              </>
            }
            action={addButton}
          >
            {isLoading ? (
              <div className="space-y-2 border-t border-border pt-3">
                {["sk-1", "sk-2"].map((key) => (
                  <Skeleton key={key} className="h-11 w-full rounded-md" />
                ))}
              </div>
            ) : isError ? (
              <ErrorState
                compact
                title="Unable to load registries"
                error={error}
                onRetry={() => {
                  void refetch();
                }}
              />
            ) : registries.length === 0 ? (
              <p className="border-t border-border pt-3 text-xs text-muted-foreground">
                No project registries configured.
              </p>
            ) : (
              <div className="divide-y divide-border border-t border-border">
                {registries.map((reg) => (
                  <ProjectRegistryRow
                    key={reg.name}
                    registry={reg}
                    project={project}
                  />
                ))}
              </div>
            )}
          </PageSection>

          <PageSection
            title="Cluster registries"
            badge={
              !available.isLoading && !available.isError ? (
                <span className="font-mono text-xs text-muted-foreground tabular-nums">
                  {sharedForProject.length}
                </span>
              ) : undefined
            }
            description="Shared pull credentials inherited read-only."
          >
            {available.isLoading ? (
              <div className="space-y-2 border-t border-border pt-3">
                {["sk-1", "sk-2"].map((key) => (
                  <Skeleton key={key} className="h-11 w-full rounded-md" />
                ))}
              </div>
            ) : available.isError ? (
              <ErrorState
                compact
                title="Unable to load shared registries"
                error={available.error}
                onRetry={() => {
                  void available.refetch();
                }}
              />
            ) : sharedForProject.length === 0 ? (
              <p className="border-t border-border pt-3 text-xs text-muted-foreground">
                No shared cluster registries available.
              </p>
            ) : (
              <div className="divide-y divide-border border-t border-border">
                {sharedForProject.map((reg) => (
                  <SharedRegistryRow key={reg.name} registry={reg} />
                ))}
              </div>
            )}
          </PageSection>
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
    <div className="space-y-6">
      <PageHeader
        title={title}
        badge={countBadge}
        description={description}
        actions={addButton}
      />

      {isLoading ? (
        <SectionCard
          role="status"
          aria-busy="true"
          aria-label="Loading registries"
          className="divide-y divide-border"
        >
          {["sk-1", "sk-2", "sk-3"].map((key) => (
            <div
              key={key}
              className="flex items-center justify-between gap-6 px-4 py-3"
            >
              <div className="flex items-center gap-3">
                <Skeleton className="size-4 rounded-sm" />
                <Skeleton className="h-3.5 w-36 rounded-sm" />
              </div>
              <Skeleton className="h-3.5 w-40 rounded-sm" />
            </div>
          ))}
        </SectionCard>
      ) : isError ? (
        <ErrorState
          title="Unable to load registries"
          error={error}
          onRetry={() => {
            void refetch();
          }}
        />
      ) : registries.length === 0 ? (
        <EmptyState
          framed
          icon={<Package weight="regular" />}
          title="No registries"
          description="Add credentials to pull private container images."
        />
      ) : (
        <div className="space-y-4">
          {showSearch && (
            <SearchInput
              value={filterQuery}
              onValueChange={setFilterQuery}
              placeholder="Filter registries..."
              aria-label="Filter registries"
            />
          )}

          {filteredRegistries.length === 0 ? (
            <div className="border-t border-border py-10 text-center">
              <p className="text-[13px] font-medium text-foreground">
                No matches for &ldquo;{filterQuery.trim()}&rdquo;
              </p>
              <Button
                size="xs"
                variant="outline"
                className="mt-3"
                onPress={() => setFilterQuery("")}
              >
                Clear
              </Button>
            </div>
          ) : (
            <SectionCard>
              <div className="hidden grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_160px_148px_36px] items-center gap-4 border-b border-border bg-surface/60 px-4 py-2 text-xs font-medium text-muted-foreground md:grid">
                <span>Registry</span>
                <span>Server</span>
                <span>Username</span>
                <span>Scope</span>
                <span className="sr-only">Actions</span>
              </div>

              <div className="divide-y divide-border">
                {filteredRegistries.map((reg) => (
                  <RegistryRow key={reg.name} registry={reg} />
                ))}
              </div>
            </SectionCard>
          )}
        </div>
      )}

      <AddRegistryDialog open={dialogOpen} onOpenChange={setDialogOpen} />
    </div>
  );
}

function formatRegistryScope(projects?: readonly string[]): string {
  if (!projects || projects.length === 0) return "All projects";
  if (projects.length === 1) return projects[0] ?? "1 project";
  return `${projects.length} projects`;
}

interface RegistryRowArgs {
  registry: api.Registry;
}

function RegistryRow({ registry }: RegistryRowArgs) {
  const preset = registryPresets.find((p) => p.id === registry.name);
  const Icon = preset?.icon;
  const label = preset?.name ?? registry.name;
  const showSlug = label.toLowerCase() !== registry.name.toLowerCase();
  const isCluster = !registry.projects || registry.projects.length === 0;
  const deleteShared = useMutation(api.registries.remove);

  return (
    <div
      className="grid grid-cols-1 items-center gap-2 px-4 py-3 transition-colors hover:bg-muted/25 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_160px_148px_36px] md:gap-4"
      data-testid="registry-row"
      data-name={registry.name}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="inline-flex shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4">
          {Icon ? <Icon /> : <Package weight="regular" />}
        </span>
        <div className="flex min-w-0 items-baseline gap-2">
          <p className="truncate text-[13.5px] font-medium text-foreground">
            {label}
          </p>
          {showSlug && (
            <span className="truncate font-mono text-[11px] text-muted-foreground/75">
              {registry.name}
            </span>
          )}
        </div>
      </div>

      <div
        className="truncate font-mono text-xs text-muted-foreground"
        title={registry.server}
      >
        {registry.server}
      </div>

      <div
        className="truncate font-mono text-xs text-muted-foreground"
        title={registry.username || undefined}
      >
        {registry.username || "—"}
      </div>

      <div
        className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
        title={
          !isCluster && registry.projects
            ? registry.projects.join(", ")
            : undefined
        }
      >
        {isCluster ? (
          <Globe weight="regular" className="size-3.5 shrink-0 opacity-70" />
        ) : (
          <FolderSimple
            weight="regular"
            className="size-3.5 shrink-0 opacity-70"
          />
        )}
        <span className="truncate">
          {formatRegistryScope(registry.projects)}
        </span>
      </div>

      <div className="flex md:justify-end">
        <ActionButton
          size="icon-xs"
          variant="ghost"
          aria-label={`Delete ${label}`}
          className="text-muted-foreground hover:text-destructive"
          icon={<Trash className="size-3.5" weight="regular" />}
          onAction={async () => {
            await deleteShared.mutateAsync(registry.name);
          }}
          onError={(err) =>
            toast.error(
              err instanceof Error ? err.message : `Failed to remove ${label}`,
            )
          }
          data-testid="registry-row-delete"
        />
      </div>
    </div>
  );
}

interface ProjectRegistryRowArgs {
  registry: api.Registry;
  project: string;
}

function ProjectRegistryRow({ registry, project }: ProjectRegistryRowArgs) {
  const preset = registryPresets.find((p) => p.id === registry.name);
  const Icon = preset?.icon;
  const label = preset?.name ?? registry.name;
  const deleteOwn = useMutation(api.registries.removeForProject);

  return (
    <div
      className="flex items-center justify-between gap-4 py-3"
      data-testid="registry-row"
      data-name={registry.name}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="inline-flex shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4">
          {Icon ? <Icon /> : <Package weight="regular" />}
        </span>
        <div className="min-w-0 space-y-0.5">
          <p className="truncate text-[13.5px] font-medium text-foreground">
            {label}
          </p>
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
          await deleteOwn.mutateAsync({ project, name: registry.name });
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
      className="flex items-center justify-between gap-4 py-3"
      data-testid="shared-registry-row"
      data-name={registry.name}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="inline-flex shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4">
          {Icon ? <Icon /> : <Package weight="regular" />}
        </span>
        <div className="min-w-0 space-y-0.5">
          <p className="truncate text-[13.5px] font-medium text-foreground">
            {label}
          </p>
          <p className="truncate font-mono text-xs text-muted-foreground">
            {registry.server}
          </p>
        </div>
      </div>

      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
        Inherited
      </span>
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

      <div className="space-y-4">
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
              data-invalid={showError("customServer") && !!errors.customServer}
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
