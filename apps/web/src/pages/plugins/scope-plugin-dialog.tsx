import {
  Button,
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldError,
  Spinner,
} from "@moonrake/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { ScopePicker } from "./scope-picker";

export interface ScopePluginDialogArgs {
  plugin: api.Plugin | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ScopePluginDialog({
  plugin,
  open,
  onOpenChange,
}: ScopePluginDialogArgs) {
  return (
    <Dialog
      isOpen={open && plugin !== null}
      onOpenChange={onOpenChange}
      className="sm:max-w-md"
    >
      {open && plugin && (
        <ScopePluginForm
          plugin={plugin}
          onClose={() => onOpenChange(false)}
        />
      )}
    </Dialog>
  );
}

interface ScopePluginFormArgs {
  plugin: api.Plugin;
  onClose: () => void;
}

function ScopePluginForm({ plugin, onClose }: ScopePluginFormArgs) {
  const [scope, setScope] = useState<api.PluginScope>(plugin.scope);
  const [validationError, setValidationError] = useState<string | null>(null);
  const updatePlugin = useMutation(api.plugins.update);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    if (scope.type === "Projects" && (scope.projects?.length ?? 0) === 0) {
      setValidationError(
        "Select at least one project or switch scope to Cluster-wide.",
      );
      return;
    }

    const cleanScope: api.PluginScope =
      scope.type === "Projects"
        ? { type: "Projects", projects: scope.projects ?? [] }
        : { type: "Cluster" };

    try {
      await updatePlugin.mutateAsync({
        name: plugin.name,
        scope: cleanScope,
      });
      toast.success(`Updated scope for ${plugin.name}`);
      onClose();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to update plugin scope",
      );
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="grid gap-4"
      data-testid="plugin-scope-form"
    >
      <DialogHeader>
        <DialogTitle>
          Edit scope for <span className="font-mono">{plugin.name}</span>
        </DialogTitle>
        <DialogDescription>
          Control which projects can create components and view panels provided
          by this plugin.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-3">
        <ScopePicker
          scope={scope}
          onChange={(next) => {
            setScope(next);
            setValidationError(null);
          }}
          disabled={updatePlugin.isPending}
        />

        {validationError && (
          <FieldError errors={[{ message: validationError }]} />
        )}
      </div>

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          size="sm"
          isDisabled={updatePlugin.isPending}
          onPress={onClose}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          isDisabled={updatePlugin.isPending}
          data-testid="plugin-scope-save"
        >
          {updatePlugin.isPending && <Spinner className="size-3.5" />}
          {updatePlugin.isPending ? "Saving..." : "Save scope"}
        </Button>
      </DialogFooter>
    </form>
  );
}
