import {
  Button,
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
  Separator,
  Spinner,
  StatusBadge,
} from "@moonrake/ui";
import { useMutation } from "@tanstack/react-query";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  BlocksIcon,
  CheckCircle2Icon,
  LayoutPanelLeftIcon,
  PlayIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import * as api from "@/lib/api";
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
    if (!inspectResult || !inspectResult.compatible) return;

    const cleanSecret = pullSecretName.trim();
    const cleanScope: api.PluginScope =
      scope.type === "Projects"
        ? { type: "Projects", projects: scope.projects ?? [] }
        : { type: "Cluster" };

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
        <DialogHeader>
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
        </DialogHeader>

        <div className="space-y-4">
          <Field data-invalid={Boolean(validationError) || liveLatestWarning}>
            <FieldLabel htmlFor="plugin-oci-ref" className="text-xs">
              OCI reference
            </FieldLabel>
            <Input
              id="plugin-oci-ref"
              value={refInput}
              onChange={(e) => {
                setRefInput(e.target.value);
                setValidationError(null);
              }}
              placeholder="ghcr.io/moonrake/plugin-postgres:v1.0.0"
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
                <AlertTriangleIcon className="size-3.5 shrink-0" />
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
              Name of a shared registry secret in the operator namespace for
              private plugin bundles.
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

  const requiresApproval = isUpdate
    ? addedCapabilities.length > 0 ||
      (existingPlugin?.status.phase === "PendingApproval" &&
        declaredCapabilities.length > 0)
    : declaredCapabilities.length > 0;

  const canConfirm =
    inspectResult.compatible &&
    (!requiresApproval || approved) &&
    !isSubmitting;

  const shortDigest = pluginUtils.formatShortDigest(
    inspectResult.resolvedDigest,
  );

  return (
    <div className="grid gap-4" data-testid="plugin-review-step">
      <DialogHeader className="flex-row items-start gap-2.5 space-y-0 pr-6">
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
          <ArrowLeftIcon className="size-4" />
        </Button>
        <div className="min-w-0 space-y-1">
          <DialogTitle className="flex flex-wrap items-center gap-2">
            <span>{inspectResult.displayName || inspectResult.name}</span>
            <span className="font-mono text-xs font-normal text-muted-foreground">
              {inspectResult.name}
            </span>
          </DialogTitle>
          <DialogDescription>
            {inspectResult.description ||
              (isUpdate
                ? "Review the updated plugin manifest and platform capabilities before applying."
                : "Review the plugin manifest and approve its platform capabilities before installing.")}
          </DialogDescription>
        </div>
      </DialogHeader>

      <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1">
        {!inspectResult.compatible ? (
          <div
            className="flex items-start gap-2.5 rounded-lg border border-severity-critical/35 bg-severity-critical/10 px-3 py-2.5 text-xs text-severity-critical-text"
            data-testid="plugin-incompatible-banner"
          >
            <ShieldAlertIcon className="mt-0.5 size-4 shrink-0" />
            <div className="space-y-0.5">
              <p className="font-semibold">Incompatible plugin version</p>
              <p>
                {inspectResult.incompatibleReason ||
                  `Plugin API version ${inspectResult.pluginApiVersion} is not compatible with this Moonrake installation.`}
              </p>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs">
            <div className="flex items-center gap-1.5 text-foreground">
              <CheckCircle2Icon className="size-3.5 text-severity-success" />
              <span>Compatible with Moonrake</span>
            </div>
            <StatusBadge tone="success" size="sm">
              API {inspectResult.pluginApiVersion}
            </StatusBadge>
          </div>
        )}

        {/* Metadata grid */}
        <div className="grid grid-cols-2 gap-2.5 rounded-lg border border-border bg-card p-3 text-xs sm:grid-cols-3">
          <div className="space-y-0.5">
            <div className="text-[11px] text-muted-foreground">Version</div>
            <div className="font-mono font-medium text-foreground">
              {inspectResult.version}
            </div>
          </div>
          <div className="space-y-0.5">
            <div className="text-[11px] text-muted-foreground">Digest</div>
            <div
              className="truncate font-mono text-foreground"
              title={inspectResult.resolvedDigest}
            >
              {shortDigest ?? inspectResult.resolvedDigest}
            </div>
          </div>
          <div className="col-span-2 space-y-0.5 sm:col-span-1">
            <div className="text-[11px] text-muted-foreground">Scope</div>
            <div className="truncate font-medium text-foreground">
              {scope.type === "Cluster"
                ? "Cluster-wide"
                : `${scope.projects?.length ?? 0} ${(scope.projects?.length ?? 0) === 1 ? "project" : "projects"}`}
            </div>
          </div>
        </div>

        {/* Contributed capabilities */}
        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-foreground">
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
            <div className="space-y-2">
              {componentTypes.length > 0 && (
                <div className="rounded-lg border border-border bg-card p-2.5 text-xs">
                  <div className="mb-1.5 flex items-center gap-1.5 font-medium text-foreground">
                    <BlocksIcon className="size-3.5 text-muted-foreground" />
                    <span>Component types ({componentTypes.length})</span>
                  </div>
                  <div className="space-y-1">
                    {componentTypes.map((ct) => (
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
                        {ct.outputs && ct.outputs.length > 0 && (
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {ct.outputs.length}{" "}
                            {ct.outputs.length === 1 ? "output" : "outputs"}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {panels.length > 0 && (
                <div className="rounded-lg border border-border bg-card p-2.5 text-xs">
                  <div className="mb-1.5 flex items-center gap-1.5 font-medium text-foreground">
                    <LayoutPanelLeftIcon className="size-3.5 text-muted-foreground" />
                    <span>Panels ({panels.length})</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {panels.map((panel) => (
                      <span
                        key={panel.id}
                        className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-[11px]"
                      >
                        <span className="font-medium text-foreground">
                          {panel.title}
                        </span>
                        <span className="font-mono text-muted-foreground">
                          ({panel.componentTypes.join(", ")})
                        </span>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {actions.length > 0 && (
                <div className="rounded-lg border border-border bg-card p-2.5 text-xs">
                  <div className="mb-1.5 flex items-center gap-1.5 font-medium text-foreground">
                    <PlayIcon className="size-3.5 text-muted-foreground" />
                    <span>Actions ({actions.length})</span>
                  </div>
                  <div className="space-y-1">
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
                        <div className="flex items-center gap-1.5">
                          <StatusBadge tone="neutral" size="sm">
                            {act.role}
                          </StatusBadge>
                          {act.mutating && (
                            <StatusBadge tone="warning" size="sm">
                              mutating
                            </StatusBadge>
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
            <h3 className="text-xs font-semibold text-foreground">
              Platform capabilities
            </h3>
            {declaredCapabilities.length > 0 && (
              <span className="text-[11px] text-muted-foreground tabular-nums">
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

        {requiresApproval && inspectResult.compatible && (
          <label
            className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-muted/40 p-3 text-xs transition-colors hover:bg-muted/60"
            data-testid="plugin-approve-permissions-label"
          >
            <input
              type="checkbox"
              checked={approved}
              onChange={(e) => setApproved(e.target.checked)}
              disabled={isSubmitting}
              data-testid="plugin-approve-permissions-checkbox"
              className="mt-0.5 size-3.5 shrink-0 cursor-pointer rounded border-border accent-primary"
            />
            <span className="font-medium text-foreground">
              I approve these platform capabilities
            </span>
          </label>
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
