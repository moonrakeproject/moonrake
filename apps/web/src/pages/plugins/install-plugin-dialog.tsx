import {
  Button,
  Checkbox,
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  MonoChip,
  Separator,
  Spinner,
  StatusBadge,
} from "@moonrake/ui";
import {
  ArrowLeft,
  Check,
  CheckCircle,
  Cube,
  Layout,
  Play,
  ShieldWarning,
  Warning,
} from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { cn } from "@/lib/utils";
import { PermissionsList } from "./permissions-list";
import { pluginUtils } from "./plugin-utils";
import { ScopePicker } from "./scope-picker";

export interface InstallPluginDialogArgs {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existingPlugin?: api.Plugin | null;
}

export function InstallPluginDialog({
  open,
  onOpenChange,
  existingPlugin = null,
}: InstallPluginDialogArgs) {
  return (
    <Dialog
      isOpen={open}
      onOpenChange={onOpenChange}
      className="sm:max-w-xl"
    >
      {open && (
        <InstallPluginFlow
          existingPlugin={existingPlugin}
          onClose={() => onOpenChange(false)}
        />
      )}
    </Dialog>
  );
}

function StepIndicator({ step }: { step: "input" | "review" }) {
  const isReview = step === "review";
  return (
    <div
      aria-label="Installation progress"
      className="flex items-center gap-2 font-mono text-[10.5px] uppercase tracking-[0.08em]"
    >
      <div
        className={cn(
          "inline-flex items-center gap-1.5",
          isReview ? "text-muted-foreground" : "font-medium text-foreground",
        )}
      >
        <span
          className={cn(
            "flex size-4 items-center justify-center rounded-full border text-[10px]",
            isReview
              ? "border-severity-success/40 bg-severity-success/15 text-severity-success-text"
              : "border-primary/40 bg-primary/15 text-primary",
          )}
        >
          {isReview ? <Check weight="bold" className="size-2.5" /> : "1"}
        </span>
        <span>1. Reference</span>
      </div>
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
      <div
        className={cn(
          "inline-flex items-center gap-1.5",
          isReview ? "font-medium text-foreground" : "text-muted-foreground/70",
        )}
      >
        <span
          className={cn(
            "flex size-4 items-center justify-center rounded-full border text-[10px]",
            isReview
              ? "border-primary/40 bg-primary/15 text-primary"
              : "border-border bg-surface text-muted-foreground",
          )}
        >
          2
        </span>
        <span>2. Review &amp; Approve</span>
      </div>
    </div>
  );
}

interface InstallPluginFlowArgs {
  existingPlugin: api.Plugin | null;
  onClose: () => void;
}

function InstallPluginFlow({ existingPlugin, onClose }: InstallPluginFlowArgs) {
  const isUpdate = existingPlugin !== null;

  const [step, setStep] = useState<"input" | "review">("input");
  const [refInput, setRefInput] = useState(existingPlugin?.ref ?? "");
  const [pullSecretName, setPullSecretName] = useState(
    existingPlugin?.pullSecretRef?.name ?? "",
  );
  const [scope, setScope] = useState<api.PluginScope>(
    existingPlugin?.scope ?? { type: "Cluster" },
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [inspectResult, setInspectResult] =
    useState<api.PluginInspectResponse | null>(null);
  const [approved, setApproved] = useState(false);

  const inspectMutation = useMutation(api.plugins.inspect);
  const installMutation = useMutation(api.plugins.install);
  const updateMutation = useMutation(api.plugins.update);

  const isSubmitting = installMutation.isPending || updateMutation.isPending;

  const trimmedRef = refInput.trim();
  const liveLatestWarning =
    trimmedRef.length > 0 &&
    /:latest(@|$)/i.test(trimmedRef.slice(trimmedRef.lastIndexOf("/") + 1));

  const handleInspect = async (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    const refCheck = pluginUtils.validateOciRef(refInput);
    if (!refCheck.valid) {
      setValidationError(refCheck.error ?? "Invalid OCI reference.");
      return;
    }

    if (scope.type === "Projects" && (scope.projects?.length ?? 0) === 0) {
      setValidationError(
        "Select at least one project or switch scope to Cluster-wide.",
      );
      return;
    }

    const cleanSecret = pullSecretName.trim();

    try {
      const result = await inspectMutation.mutateAsync({
        ref: trimmedRef,
        pullSecretRef: cleanSecret ? { name: cleanSecret } : undefined,
        existingPlugin: existingPlugin?.name,
      });
      setInspectResult(result);
      setApproved(false);
      setStep("review");
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to inspect plugin image.";
      setValidationError(message);
    }
  };

  const handleConfirm = async () => {
    if (
      !inspectResult ||
      !inspectResult.compatible ||
      inspectResult.runtimeCompatible === false
    ) {
      return;
    }

    const cleanSecret = pullSecretName.trim();
    const cleanScope: api.PluginScope =
      scope.type === "Projects"
        ? { type: "Projects", projects: scope.projects ?? [] }
        : { type: "Cluster" };
    const runtimePerms = inspectResult.declaredRuntimePermissions;
    const hasRuntimePerms =
      runtimePerms !== undefined && Object.keys(runtimePerms).length > 0;

    try {
      if (isUpdate && existingPlugin) {
        const hadPullSecret = Boolean(existingPlugin.pullSecretRef?.name);
        await updateMutation.mutateAsync({
          name: existingPlugin.name,
          ref: trimmedRef,
          pullSecretRef: cleanSecret ? { name: cleanSecret } : undefined,
          clearPullSecret: hadPullSecret && !cleanSecret ? true : undefined,
          scope: cleanScope,
          approvedCapabilities: inspectResult.declaredCapabilities,
          ...(hasRuntimePerms
            ? { approvedRuntimePermissions: runtimePerms }
            : {}),
        });
        toast.success(`Updated plugin ${existingPlugin.name}`);
      } else {
        await installMutation.mutateAsync({
          name: inspectResult.name,
          ref: trimmedRef,
          pullSecretRef: cleanSecret ? { name: cleanSecret } : undefined,
          scope: cleanScope,
          enabled: true,
          approvedCapabilities: inspectResult.declaredCapabilities,
          ...(hasRuntimePerms
            ? { approvedRuntimePermissions: runtimePerms }
            : {}),
        });
        toast.success(`Installed plugin ${inspectResult.name}`);
      }
      onClose();
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : isUpdate
            ? "Failed to update plugin"
            : "Failed to install plugin",
      );
    }
  };

  if (step === "input" || !inspectResult) {
    return (
      <form
        onSubmit={handleInspect}
        className="grid gap-4"
        data-testid="plugin-inspect-form"
      >
        <DialogHeader className="space-y-2.5">
          <StepIndicator step="input" />
          <div className="space-y-1">
            <DialogTitle>
              {isUpdate && existingPlugin
                ? `Update ${existingPlugin.name}`
                : "Install plugin"}
            </DialogTitle>
            <DialogDescription>
              {isUpdate
                ? "Inspect a new pinned OCI reference to review changes and capability diffs before updating."
                : "Inspect a pinned OCI plugin bundle to review its features and requested platform capabilities before installing."}
            </DialogDescription>
          </div>
        </DialogHeader>

        <div className="space-y-4">
          <Field data-invalid={Boolean(validationError) || liveLatestWarning}>
            <FieldLabel htmlFor="plugin-oci-ref" className="text-xs">
              OCI reference
            </FieldLabel>
            <Input
              id="plugin-oci-ref"
              inputSize="sm"
              value={refInput}
              onChange={(e) => {
                setRefInput(e.target.value);
                setValidationError(null);
              }}
              placeholder="ghcr.io/moonrakeproject/plugins:v0.1.0"
              className="font-mono text-xs"
              autoFocus
              disabled={inspectMutation.isPending}
              data-testid="plugin-ref-input"
              aria-invalid={Boolean(validationError) || liveLatestWarning}
            />
            <FieldDescription className="text-xs">
              Must be pinned to a specific version tag or sha256 digest. Floating{" "}
              <code className="font-mono">:latest</code> tags are not allowed.
            </FieldDescription>
            {liveLatestWarning && !validationError && (
              <div
                className="flex items-center gap-1.5 text-xs text-destructive"
                data-testid="plugin-latest-warning"
              >
                <Warning weight="regular" className="size-3.5 shrink-0" />
                <span>
                  Floating <code className="font-mono">:latest</code> tag is
                  blocked. Pin a version tag or digest instead.
                </span>
              </div>
            )}
          </Field>

          <Field>
            <FieldLabel htmlFor="plugin-pull-secret" className="text-xs">
              Image pull secret (optional)
            </FieldLabel>
            <Input
              id="plugin-pull-secret"
              inputSize="sm"
              value={pullSecretName}
              onChange={(e) => {
                setPullSecretName(e.target.value);
                setValidationError(null);
              }}
              placeholder="registry-secret-name"
              className="font-mono text-xs"
              disabled={inspectMutation.isPending}
              data-testid="plugin-pull-secret-input"
            />
            <FieldDescription className="text-xs">
              Name of a shared registry credential for pulling private plugin
              images.
            </FieldDescription>
          </Field>

          <ScopePicker
            scope={scope}
            onChange={(next) => {
              setScope(next);
              setValidationError(null);
            }}
            disabled={inspectMutation.isPending}
          />

          {validationError && (
            <FieldError
              errors={[{ message: validationError }]}
              data-testid="plugin-inspect-error"
            />
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            isDisabled={inspectMutation.isPending}
            onPress={onClose}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            isDisabled={inspectMutation.isPending || liveLatestWarning}
            data-testid="plugin-inspect-submit"
          >
            {inspectMutation.isPending && <Spinner className="size-3.5" />}
            {inspectMutation.isPending ? "Inspecting..." : "Inspect"}
          </Button>
        </DialogFooter>
      </form>
    );
  }

  const componentTypes = inspectResult.componentTypes ?? [];
  const panels = inspectResult.panels ?? [];
  const actions = inspectResult.actions ?? [];
  const declaredCapabilities = inspectResult.declaredCapabilities ?? [];
  const addedCapabilities = inspectResult.addedCapabilities ?? [];
  const declaredRuntimePermissions =
    inspectResult.declaredRuntimePermissions ?? {};
  const addedRuntimePermissions = inspectResult.addedRuntimePermissions ?? {};
  const runtimePermissionEntries = Object.entries(
    declaredRuntimePermissions,
  ).filter(([, perms]) => perms.length > 0);
  const totalDeclaredRuntimePermissions = runtimePermissionEntries.reduce(
    (sum, [, perms]) => sum + perms.length,
    0,
  );
  const totalAddedRuntimePermissions = Object.values(
    addedRuntimePermissions,
  ).reduce((sum, perms) => sum + perms.length, 0);

  const isRuntimeCompatible = inspectResult.runtimeCompatible !== false;

  const requiresApproval = isUpdate
    ? addedCapabilities.length > 0 ||
      totalAddedRuntimePermissions > 0 ||
      (existingPlugin?.status.phase === "PendingApproval" &&
        (declaredCapabilities.length > 0 ||
          totalDeclaredRuntimePermissions > 0))
    : declaredCapabilities.length > 0 || totalDeclaredRuntimePermissions > 0;

  const canConfirm =
    inspectResult.compatible &&
    isRuntimeCompatible &&
    (!requiresApproval || approved) &&
    !isSubmitting;

  const shortDigest = pluginUtils.formatShortDigest(
    inspectResult.resolvedDigest,
  );

  return (
    <div className="grid gap-4" data-testid="plugin-review-step">
      <DialogHeader className="space-y-2.5 pr-6">
        <StepIndicator step="review" />
        <div className="flex items-start gap-2.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Back to reference and scope"
            isDisabled={isSubmitting}
            onPress={() => setStep("input")}
            className="mt-0.5 shrink-0"
            data-testid="plugin-review-back"
          >
            <ArrowLeft weight="regular" className="size-4" />
          </Button>
          <div className="min-w-0 space-y-1">
            <DialogTitle className="flex flex-wrap items-center gap-2">
              <span>{inspectResult.displayName || inspectResult.name}</span>
              <MonoChip tone="muted">{inspectResult.name}</MonoChip>
            </DialogTitle>
            <DialogDescription>
              {inspectResult.description ||
                (isUpdate
                  ? "Review the updated plugin manifest and platform capabilities before applying."
                  : "Review the plugin manifest and approve its platform capabilities before installing.")}
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>

      <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1">
        {!inspectResult.compatible ? (
          <div
            className="flex items-start gap-2.5 rounded-lg border border-severity-critical/35 bg-severity-critical/10 px-3 py-2.5 text-xs text-severity-critical-text"
            data-testid="plugin-incompatible-banner"
          >
            <ShieldWarning weight="regular" className="mt-0.5 size-4 shrink-0" />
            <div className="space-y-0.5">
              <p className="font-semibold">Incompatible plugin version</p>
              <p>
                {inspectResult.incompatibleReason ||
                  `Plugin API version ${inspectResult.pluginApiVersion} is not compatible with this Moonrake installation.`}
              </p>
            </div>
          </div>
        ) : !isRuntimeCompatible ? (
          <div
            className="flex items-start gap-2.5 rounded-lg border border-severity-critical/35 bg-severity-critical/10 px-3 py-2.5 text-xs text-severity-critical-text"
            data-testid="plugin-runtime-incompatible-banner"
          >
            <ShieldWarning weight="regular" className="mt-0.5 size-4 shrink-0" />
            <div className="space-y-0.5">
              <p className="font-semibold">Incompatible runtime</p>
              <p>
                This plugin does not support the active runtime (
                <code className="font-mono">
                  {inspectResult.runtimeName ?? "current"}
                </code>
                ).
              </p>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface/70 px-3 py-2 text-xs">
            <div className="flex items-center gap-1.5 text-foreground">
              <CheckCircle
                weight="regular"
                className="size-3.5 text-severity-success"
              />
              <span>Compatible with Moonrake</span>
            </div>
            <StatusBadge tone="success" size="sm">
              API {inspectResult.pluginApiVersion}
            </StatusBadge>
          </div>
        )}

        {/* Metadata summary */}
        <div className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-surface/70 p-3 text-xs sm:grid-cols-3">
          <div className="space-y-1">
            <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground/80">
              Version
            </div>
            <div className="font-mono font-medium text-foreground">
              {inspectResult.version}
            </div>
          </div>
          <div className="space-y-1">
            <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground/80">
              Digest
            </div>
            <div
              className="truncate font-mono text-foreground"
              title={inspectResult.resolvedDigest}
            >
              {shortDigest ?? inspectResult.resolvedDigest}
            </div>
          </div>
          <div className="col-span-2 space-y-1 sm:col-span-1">
            <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground/80">
              Scope
            </div>
            <div className="truncate font-medium text-foreground">
              {scope.type === "Cluster"
                ? "Cluster-wide"
                : `${scope.projects?.length ?? 0} ${(scope.projects?.length ?? 0) === 1 ? "project" : "projects"}`}
            </div>
          </div>
        </div>

        {/* Contributed capabilities */}
        <div className="space-y-2">
          <h3 className="font-mono text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground/80">
            Contributed capabilities
          </h3>
          {componentTypes.length === 0 &&
          panels.length === 0 &&
          actions.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              This plugin does not register any component types, panels, or
              actions.
            </p>
          ) : (
            <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface/70 text-xs">
              {componentTypes.length > 0 && (
                <div className="space-y-1.5 p-3">
                  <div className="flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground/80">
                    <Cube weight="regular" className="size-3.5" />
                    <span>Component types ({componentTypes.length})</span>
                  </div>
                  <div className="space-y-1.5">
                    {componentTypes.map((ct) => {
                      const runtimes = ct.supportedRuntimes ?? [];
                      const isPortable =
                        runtimes.length === 0 ||
                        runtimes.includes("*") ||
                        Boolean(ct.coreResource);
                      return (
                        <div
                          key={ct.id}
                          className="flex items-baseline justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <span className="font-medium text-foreground">
                              {ct.displayName}
                            </span>{" "}
                            <span className="font-mono text-[11px] text-muted-foreground">
                              {ct.id}
                            </span>
                            {ct.description && (
                              <p className="text-[11px] text-muted-foreground">
                                {ct.description}
                              </p>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <MonoChip tone={isPortable ? "muted" : "warning"}>
                              {isPortable
                                ? "Portable"
                                : `${runtimes.join(", ")} only`}
                            </MonoChip>
                            {ct.outputs && ct.outputs.length > 0 && (
                              <MonoChip tone="muted">
                                {ct.outputs.length}{" "}
                                {ct.outputs.length === 1 ? "output" : "outputs"}
                              </MonoChip>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {panels.length > 0 && (
                <div className="space-y-1.5 p-3">
                  <div className="flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground/80">
                    <Layout weight="regular" className="size-3.5" />
                    <span>Panels ({panels.length})</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {panels.map((panel) => (
                      <MonoChip key={panel.id}>
                        <span className="font-sans font-medium text-foreground">
                          {panel.title}
                        </span>
                        <span className="text-muted-foreground">
                          ({panel.componentTypes.join(", ")})
                        </span>
                      </MonoChip>
                    ))}
                  </div>
                </div>
              )}

              {actions.length > 0 && (
                <div className="space-y-1.5 p-3">
                  <div className="flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground/80">
                    <Play weight="regular" className="size-3.5" />
                    <span>Actions ({actions.length})</span>
                  </div>
                  <div className="space-y-1.5">
                    {actions.map((act) => (
                      <div
                        key={act.id}
                        className="flex flex-wrap items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <span className="font-medium text-foreground">
                            {act.displayName}
                          </span>{" "}
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {act.id}
                          </span>
                        </div>
                        <div className="flex items-center gap-1">
                          <MonoChip tone="muted">{act.role}</MonoChip>
                          {act.mutating && (
                            <MonoChip tone="warning">mutating</MonoChip>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <Separator />

        {/* Platform capabilities */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-mono text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground/80">
              Platform capabilities
            </h3>
            {declaredCapabilities.length > 0 && (
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {declaredCapabilities.length}{" "}
                {declaredCapabilities.length === 1
                  ? "capability"
                  : "capabilities"}
              </span>
            )}
          </div>

          <PermissionsList
            declaredCapabilities={declaredCapabilities}
            addedCapabilities={addedCapabilities}
            isUpdate={isUpdate}
          />
        </div>

        {runtimePermissionEntries.length > 0 && (
          <div className="space-y-2" data-testid="plugin-runtime-permissions">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-mono text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground/80">
                Runtime resource permissions
              </h3>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {totalDeclaredRuntimePermissions}{" "}
                {totalDeclaredRuntimePermissions === 1
                  ? "resource"
                  : "resources"}
              </span>
            </div>
            <div className="space-y-2 rounded-lg border border-border bg-surface/70 p-3 text-xs">
              {runtimePermissionEntries.map(([rt, perms]) => {
                const addedSet = new Set(addedRuntimePermissions[rt] ?? []);
                return (
                  <div key={rt} className="space-y-1.5">
                    <div className="font-medium capitalize text-foreground">
                      {rt} custom resources
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {perms.map((perm) => (
                        <MonoChip
                          key={perm}
                          tone={addedSet.has(perm) ? "warning" : "muted"}
                        >
                          {perm}
                          {isUpdate && addedSet.has(perm) ? " (new)" : ""}
                        </MonoChip>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {requiresApproval && inspectResult.compatible && isRuntimeCompatible && (
          <div
            className="rounded-lg border border-border bg-surface/70 p-3 transition-colors hover:border-border-strong"
            data-testid="plugin-approve-permissions-label"
          >
            <Checkbox
              checked={approved}
              onChange={(e) => setApproved(e.target.checked)}
              disabled={isSubmitting}
              data-testid="plugin-approve-permissions-checkbox"
              containerClassName="w-full"
              label={
                totalDeclaredRuntimePermissions > 0
                  ? "I approve these platform capabilities and runtime resource permissions"
                  : "I approve these platform capabilities"
              }
            />
          </div>
        )}
      </div>

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          size="sm"
          isDisabled={isSubmitting}
          onPress={() => setStep("input")}
        >
          Back
        </Button>
        <Button
          type="button"
          size="sm"
          isDisabled={!canConfirm}
          onPress={() => {
            void handleConfirm();
          }}
          data-testid="plugin-confirm-install"
        >
          {isSubmitting && <Spinner className="size-3.5" />}
          {isUpdate
            ? isSubmitting
              ? "Updating..."
              : "Update"
            : isSubmitting
              ? "Installing..."
              : "Install"}
        </Button>
      </DialogFooter>
    </div>
  );
}
