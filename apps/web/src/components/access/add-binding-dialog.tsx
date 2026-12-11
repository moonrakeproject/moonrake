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
  Spinner,
} from "@moonrake/ui";
import { useMutation } from "@tanstack/react-query";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { cn } from "@/lib/utils";
import { BUILTIN_ROLES, isBuiltinRole, isSubjectKind } from "./roles";

export interface AddBindingDialogArgs {
  scope: api.AccessScope;
  project?: string;
  env?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

interface SubjectRow {
  id: number;
  kind: api.AccessSubjectKind;
  name: string;
}

type GrantMode = "role" | "action";

function scopeTitle(scope: api.AccessScope, project?: string, env?: string) {
  if (scope === "cluster") return "Add cluster binding";
  if (scope === "environment" && env) return `Add binding for ${env}`;
  if (project) return `Add project binding for ${project}`;
  return "Add project binding";
}

function scopeDescription(scope: api.AccessScope) {
  if (scope === "cluster") {
    return "Grants a built-in Moonrake role across the entire cluster.";
  }
  if (scope === "environment") {
    return "Grants a role or single plugin action in this environment only.";
  }
  return "Grants a role or single plugin action in this project and automatically propagates to all environments.";
}

export function AddBindingDialog({
  scope,
  project,
  env,
  open,
  onOpenChange,
}: AddBindingDialogArgs) {
  return (
    <Dialog
      isOpen={open}
      onOpenChange={onOpenChange}
      className="sm:max-w-md"
    >
      {open && (
        <AddBindingForm
          scope={scope}
          project={project}
          env={env}
          onClose={() => onOpenChange(false)}
        />
      )}
    </Dialog>
  );
}

function AddBindingForm({
  scope,
  project,
  env,
  onClose,
}: {
  scope: api.AccessScope;
  project?: string;
  env?: string;
  onClose: () => void;
}) {
  const allowActionGrant = scope !== "cluster";
  const [grantMode, setGrantMode] = useState<GrantMode>("role");
  const [roleName, setRoleName] = useState<api.BuiltinRole>("moonrake-viewer");
  const [plugin, setPlugin] = useState("");
  const [action, setAction] = useState("");
  const [bindingName, setBindingName] = useState("");
  const [subjects, setSubjects] = useState<SubjectRow[]>([
    { id: 1, kind: "User", name: "" },
  ]);
  const [nextId, setNextId] = useState(2);
  const [validationError, setValidationError] = useState<string | null>(null);

  const createCluster = useMutation(api.access.createCluster);
  const createProject = useMutation(api.access.createProject);
  const createEnv = useMutation(api.access.createEnvironment);

  const isPending =
    createCluster.isPending || createProject.isPending || createEnv.isPending;

  const selectedRoleMeta = BUILTIN_ROLES.find((r) => r.name === roleName);

  const updateSubject = (
    id: number,
    patch: Partial<Pick<SubjectRow, "kind" | "name">>,
  ) => {
    setSubjects((prev) =>
      prev.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    );
    setValidationError(null);
  };

  const addSubjectRow = () => {
    setSubjects((prev) => [...prev, { id: nextId, kind: "User", name: "" }]);
    setNextId((id) => id + 1);
  };

  const removeSubjectRow = (id: number) => {
    setSubjects((prev) => (prev.length > 1 ? prev.filter((r) => r.id !== id) : prev));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedSubjects: api.AccessSubject[] = subjects
      .map((s) => ({ kind: s.kind, name: s.name.trim() }))
      .filter((s) => s.name.length > 0);

    if (cleanedSubjects.length === 0) {
      setValidationError("Add at least one user or group name.");
      return;
    }

    const trimmedName = bindingName.trim() || undefined;

    if (grantMode === "action" && allowActionGrant) {
      const cleanPlugin = plugin.trim();
      const cleanAction = action.trim();
      if (!cleanPlugin || !cleanAction) {
        setValidationError("Both plugin and action are required for an action grant.");
        return;
      }
      try {
        if (scope === "environment" && project && env) {
          await createEnv.mutateAsync({
            project,
            env,
            action: { plugin: cleanPlugin, action: cleanAction },
            subjects: cleanedSubjects,
            name: trimmedName,
          });
        } else if (scope === "project" && project) {
          await createProject.mutateAsync({
            project,
            action: { plugin: cleanPlugin, action: cleanAction },
            subjects: cleanedSubjects,
            name: trimmedName,
          });
        }
        toast.success("Access binding created");
        onClose();
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Failed to create binding",
        );
      }
      return;
    }

    try {
      if (scope === "cluster") {
        await createCluster.mutateAsync({
          roleName,
          subjects: cleanedSubjects,
          name: trimmedName,
        });
      } else if (scope === "environment" && project && env) {
        await createEnv.mutateAsync({
          project,
          env,
          roleName,
          subjects: cleanedSubjects,
          name: trimmedName,
        });
      } else if (scope === "project" && project) {
        await createProject.mutateAsync({
          project,
          roleName,
          subjects: cleanedSubjects,
          name: trimmedName,
        });
      }
      toast.success("Access binding created");
      onClose();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to create binding",
      );
    }
  };

  return (
    <form onSubmit={handleSubmit} className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{scopeTitle(scope, project, env)}</DialogTitle>
        <DialogDescription>{scopeDescription(scope)}</DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        {allowActionGrant && (
          <Field>
            <FieldLabel className="text-xs">Grant type</FieldLabel>
            <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-border bg-muted/40 p-1">
              <button
                type="button"
                onClick={() => {
                  setGrantMode("role");
                  setValidationError(null);
                }}
                data-testid="binding-grant-role"
                className={cn(
                  "cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                  grantMode === "role"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Built-in role
              </button>
              <button
                type="button"
                onClick={() => {
                  setGrantMode("action");
                  setValidationError(null);
                }}
                data-testid="binding-grant-action"
                className={cn(
                  "cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                  grantMode === "action"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Single action
              </button>
            </div>
          </Field>
        )}

        {grantMode === "role" || !allowActionGrant ? (
          <Field>
            <FieldLabel htmlFor="binding-role" className="text-xs">
              Role
            </FieldLabel>
            <select
              id="binding-role"
              value={roleName}
              onChange={(e) => {
                if (isBuiltinRole(e.target.value)) {
                  setRoleName(e.target.value);
                }
              }}
              data-testid="binding-role-select"
              className="h-8 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
            >
              {BUILTIN_ROLES.map((role) => (
                <option key={role.name} value={role.name}>
                  {role.label} ({role.name})
                </option>
              ))}
            </select>
            {selectedRoleMeta && (
              <FieldDescription className="text-xs">
                {selectedRoleMeta.description}
              </FieldDescription>
            )}
          </Field>
        ) : (
          <div className="grid grid-cols-2 gap-3">
            <Field>
              <FieldLabel htmlFor="binding-plugin" className="text-xs">
                Plugin
              </FieldLabel>
              <Input
                id="binding-plugin"
                value={plugin}
                onChange={(e) => {
                  setPlugin(e.target.value);
                  setValidationError(null);
                }}
                placeholder="postgres"
                className="font-mono text-xs"
                data-testid="binding-plugin-input"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="binding-action" className="text-xs">
                Action
              </FieldLabel>
              <Input
                id="binding-action"
                value={action}
                onChange={(e) => {
                  setAction(e.target.value);
                  setValidationError(null);
                }}
                placeholder="backup"
                className="font-mono text-xs"
                data-testid="binding-action-input"
              />
            </Field>
          </div>
        )}

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <FieldLabel className="text-xs">Subjects</FieldLabel>
            <button
              type="button"
              onClick={addSubjectRow}
              className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
            >
              <PlusIcon className="size-3" />
              Add subject
            </button>
          </div>
          <div className="space-y-2">
            {subjects.map((subject, idx) => (
              <div key={subject.id} className="flex items-center gap-2">
                <select
                  aria-label={`Subject ${idx + 1} kind`}
                  value={subject.kind}
                  onChange={(e) => {
                    if (isSubjectKind(e.target.value)) {
                      updateSubject(subject.id, { kind: e.target.value });
                    }
                  }}
                  data-testid={`binding-subject-kind-${idx}`}
                  className="h-8 w-24 shrink-0 rounded-lg border border-input bg-transparent px-2 text-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
                >
                  <option value="User">User</option>
                  <option value="Group">Group</option>
                </select>
                <Input
                  aria-label={`Subject ${idx + 1} name`}
                  value={subject.name}
                  onChange={(e) =>
                    updateSubject(subject.id, { name: e.target.value })
                  }
                  placeholder={
                    subject.kind === "Group"
                      ? "oidc:platform-team"
                      : "oidc:alice@example.com"
                  }
                  autoFocus={idx === 0}
                  className="font-mono text-xs"
                  data-testid={`binding-subject-name-${idx}`}
                />
                {subjects.length > 1 && (
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label="Remove subject"
                    className="shrink-0 text-muted-foreground hover:text-destructive"
                    onPress={() => removeSubjectRow(subject.id)}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                )}
              </div>
            ))}
          </div>
        </div>

        <Field>
          <FieldLabel htmlFor="binding-name" className="text-xs">
            Binding name (optional)
          </FieldLabel>
          <Input
            id="binding-name"
            value={bindingName}
            onChange={(e) => setBindingName(e.target.value)}
            placeholder="Auto-generated if left blank"
            className="font-mono text-xs"
            data-testid="binding-name-input"
          />
        </Field>

        {validationError && (
          <FieldError errors={[{ message: validationError }]} />
        )}
      </div>

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          size="sm"
          isDisabled={isPending}
          onPress={onClose}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          isDisabled={isPending}
          data-testid="binding-submit"
        >
          {isPending && <Spinner className="size-3.5" />}
          Add binding
        </Button>
      </DialogFooter>
    </form>
  );
}
