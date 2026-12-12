import {
  Button,
  Checkbox,
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ErrorState,
  Field,
  FieldLabel,
  Input,
  MonoChip,
  Separator,
  Spinner,
  TreeView,
} from "@moonrake/ui";
import { ShieldWarning, Warning } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { pluginUtils } from "./plugin-utils";

export interface RemovePluginDialogArgs {
  plugin: api.Plugin | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRemoved?: () => void;
}

export function RemovePluginDialog({
  plugin,
  open,
  onOpenChange,
  onRemoved,
}: RemovePluginDialogArgs) {
  return (
    <Dialog
      isOpen={open && plugin !== null}
      onOpenChange={onOpenChange}
      className="sm:max-w-lg"
    >
      {open && plugin && (
        <RemovePluginContent
          plugin={plugin}
          onClose={() => onOpenChange(false)}
          onRemoved={onRemoved}
        />
      )}
    </Dialog>
  );
}

interface RemovePluginContentArgs {
  plugin: api.Plugin;
  onClose: () => void;
  onRemoved?: () => void;
}

function RemovePluginContent({
  plugin,
  onClose,
  onRemoved,
}: RemovePluginContentArgs) {
  const [confirmName, setConfirmName] = useState("");
  const [acknowledgedUnmanaged, setAcknowledgedUnmanaged] = useState(false);

  const dependentsQuery = useQuery({
    ...api.plugins.dependents(plugin.name),
    staleTime: 0,
    refetchOnMount: "always",
  });

  const removeMutation = useMutation(api.plugins.remove);

  const dependents = dependentsQuery.data;
  const totalComponents = dependents?.totalComponents ?? 0;
  const hasDependents = totalComponents > 0;

  const treeNodes = useMemo(
    () => (dependents ? pluginUtils.buildDependentsTree(dependents) : []),
    [dependents],
  );

  const canForceRemove =
    hasDependents &&
    acknowledgedUnmanaged &&
    confirmName.trim() === plugin.name &&
    !removeMutation.isPending;

  const handleRemove = async (force: boolean) => {
    try {
      await removeMutation.mutateAsync({ name: plugin.name, force });
      toast.success(
        force
          ? `Force-removed plugin ${plugin.name}`
          : `Removed plugin ${plugin.name}`,
      );
      onClose();
      onRemoved?.();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to remove plugin",
      );
    }
  };

  return (
    <div className="grid gap-4" data-testid="remove-plugin-dialog">
      <DialogHeader>
        <DialogTitle>
          Remove <span className="font-mono">{plugin.name}</span>?
        </DialogTitle>
        <DialogDescription>
          {dependentsQuery.isLoading
            ? "Checking for dependent components across projects and environments..."
            : hasDependents
              ? "Active components depend on this plugin. Standard removal is blocked until they are deleted."
              : "No components currently depend on this plugin. Removing it will uninstall its backend and RBAC bindings."}
        </DialogDescription>
      </DialogHeader>

      {dependentsQuery.isLoading ? (
        <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
          <Spinner className="size-4" />
          <span>Checking dependent components...</span>
        </div>
      ) : dependentsQuery.isError ? (
        <ErrorState
          compact
          title="Unable to check dependent components"
          error={dependentsQuery.error}
          onRetry={() => {
            void dependentsQuery.refetch();
          }}
        />
      ) : hasDependents && dependents ? (
        <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1">
          <div
            className="flex items-start gap-2.5 rounded-lg border border-severity-warning/30 bg-severity-warning/10 px-3 py-2.5 text-xs text-severity-warning-text"
            data-testid="remove-plugin-blocked-banner"
          >
            <Warning weight="regular" className="mt-0.5 size-4 shrink-0" />
            <div className="space-y-1">
              <p className="font-semibold">
                Removal blocked — {totalComponents}{" "}
                {totalComponents === 1
                  ? "component depends"
                  : "components depend"}{" "}
                on <span className="font-mono">{plugin.name}</span>
              </p>
              <p>
                Delete the dependent components listed below before removing
                this plugin cleanly, or use force removal below.
              </p>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground/80">
              Dependent components ({dependents.projects.length}{" "}
              {dependents.projects.length === 1 ? "project" : "projects"})
            </div>
            <TreeView
              nodes={treeNodes}
              defaultExpandAll
              ariaLabel={`Components depending on ${plugin.name}`}
              className="max-h-56 overflow-y-auto"
            />
          </div>

          <Separator />

          <div
            className="space-y-3 rounded-lg border border-destructive/30 bg-destructive/[0.06] p-3.5"
            data-testid="remove-plugin-force-section"
          >
            <div className="flex items-start gap-2 text-xs">
              <ShieldWarning
                weight="regular"
                className="mt-0.5 size-4 shrink-0 text-destructive"
              />
              <div className="space-y-0.5">
                <p className="font-semibold text-destructive">Force remove</p>
                <p className="leading-relaxed text-muted-foreground">
                  Uninstalling this plugin while components still depend on it
                  will leave existing workloads and data running unmanaged.
                  Moonrake will no longer reconcile or display plugin panels for
                  those components.
                </p>
              </div>
            </div>

            <Checkbox
              checked={acknowledgedUnmanaged}
              onChange={(e) => setAcknowledgedUnmanaged(e.target.checked)}
              disabled={removeMutation.isPending}
              data-testid="remove-plugin-force-ack"
              className="checked:border-destructive checked:bg-destructive dark:checked:border-destructive dark:checked:bg-destructive"
              label={
                <span className="text-xs font-normal text-foreground">
                  I understand that existing workloads and data will stay
                  running unmanaged.
                </span>
              }
            />

            <Field>
              <FieldLabel
                htmlFor="force-remove-confirm-name"
                className="text-xs"
              >
                Type{" "}
                <span className="font-mono font-semibold text-foreground">
                  {plugin.name}
                </span>{" "}
                to confirm force removal
              </FieldLabel>
              <Input
                id="force-remove-confirm-name"
                inputSize="sm"
                value={confirmName}
                onChange={(e) => setConfirmName(e.target.value)}
                placeholder={plugin.name}
                className="font-mono text-xs"
                disabled={removeMutation.isPending}
                data-testid="remove-plugin-force-input"
              />
            </Field>
          </div>
        </div>
      ) : (
        <div
          className="space-y-2 rounded-lg border border-border bg-surface/70 px-3.5 py-3 text-xs text-muted-foreground"
          data-testid="remove-plugin-safe-summary"
        >
          <p className="leading-relaxed">
            Plugin <span className="font-mono text-foreground">{plugin.name}</span>{" "}
            has no dependent components and can be safely removed.
          </p>
          <div className="flex items-center gap-2">
            <span className="font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground/80">
              Ref
            </span>
            <MonoChip className="max-w-full truncate" title={plugin.ref}>
              {plugin.ref}
            </MonoChip>
          </div>
        </div>
      )}

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          size="sm"
          isDisabled={removeMutation.isPending}
          onPress={onClose}
        >
          Cancel
        </Button>

        {!dependentsQuery.isLoading && !dependentsQuery.isError && (
          hasDependents ? (
            <Button
              type="button"
              variant="destructive-solid"
              size="sm"
              isDisabled={!canForceRemove}
              onPress={() => {
                void handleRemove(true);
              }}
              data-testid="remove-plugin-force-submit"
            >
              {removeMutation.isPending && <Spinner className="size-3.5" />}
              {removeMutation.isPending ? "Removing..." : "Force remove"}
            </Button>
          ) : (
            <Button
              type="button"
              variant="destructive-solid"
              size="sm"
              isDisabled={removeMutation.isPending}
              onPress={() => {
                void handleRemove(false);
              }}
              data-testid="remove-plugin-confirm-submit"
            >
              {removeMutation.isPending && <Spinner className="size-3.5" />}
              {removeMutation.isPending ? "Removing..." : "Remove plugin"}
            </Button>
          )
        )}
      </DialogFooter>
    </div>
  );
}
