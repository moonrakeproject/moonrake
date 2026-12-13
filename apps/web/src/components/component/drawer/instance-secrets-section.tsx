import {
  Button,
  CopyButton,
  SectionCard,
  SectionCardContent,
  SectionCardHeader,
  Spinner,
} from "@moonrake/ui";
import {
  Check,
  Eye,
  EyeSlash,
  PencilSimple,
  Plus,
  Trash,
  X,
} from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { changesetUtils } from "@/components/changeset";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { cn } from "@/lib/utils";

export interface InstanceSecretsSectionArgs {
  project: string;
  env: string;
  instanceName: string;
}

function stagedRowClasses(op?: api.StagedChangeOp): string {
  switch (op) {
    case "create":
      return "bg-severity-success/[0.06] hover:bg-severity-success/[0.10]";
    case "update":
      return "bg-severity-warning/[0.06] hover:bg-severity-warning/[0.10]";
    case "delete":
      return "bg-severity-critical/[0.06] opacity-75 hover:bg-severity-critical/[0.10]";
    default:
      return "hover:bg-muted/25";
  }
}

function stagedLabel(op?: api.StagedChangeOp): string | null {
  switch (op) {
    case "create":
      return "added";
    case "update":
      return "modified";
    case "delete":
      return "removed";
    default:
      return null;
  }
}

export function InstanceSecretsSection({
  project,
  env,
  instanceName,
}: InstanceSecretsSectionArgs) {
  const can = useCan(project, env);
  const canList = can("secrets.list");
  const canManage = can("secrets.manage");
  const canStage = can("changesets.write");
  const canReadChangesets = can("changesets.read");

  const secretsQuery = useQuery({
    ...api.secrets.listInstance(project, env, instanceName),
    enabled: Boolean(project && env && instanceName && canList),
  });
  const changesetQuery = useQuery({
    ...api.changesets.get(project, env),
    enabled: Boolean(project && env && canReadChangesets),
  });

  const upsertInstance = useMutation(api.secrets.upsertInstance);
  const removeInstance = useMutation(api.secrets.removeInstanceKey);
  const stageChange = useMutation(api.changesets.stage);

  const [newKey, setNewKey] = useState("");
  const [newVal, setNewVal] = useState("");
  const [showNewVal, setShowNewVal] = useState(false);
  const [editing, setEditing] = useState<{
    key: string;
    value: string;
    showValue: boolean;
  } | null>(null);

  const newKeyRef = useRef<HTMLInputElement>(null);
  const editValRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing?.key) editValRef.current?.focus();
  }, [editing?.key]);

  const liveSecrets = useMemo(
    () => secretsQuery.data ?? [],
    [secretsQuery.data],
  );
  const liveKeySet = useMemo(
    () => new Set(liveSecrets.map((s) => s.key)),
    [liveSecrets],
  );
  const rows = useMemo(
    () =>
      changesetUtils.mergeInstanceSecrets({
        instance: instanceName,
        live: liveSecrets,
        changes: changesetQuery.data?.changes ?? [],
      }),
    [instanceName, liveSecrets, changesetQuery.data?.changes],
  );

  if (!canList) return null;

  const busy =
    upsertInstance.isPending ||
    removeInstance.isPending ||
    stageChange.isPending;

  const saveKey = async (key: string, value: string): Promise<boolean> => {
    if (!key || !value || busy) return false;
    try {
      if (canStage) {
        await stageChange.mutateAsync({
          project,
          env,
          kind: "instanceSecret",
          name: `${instanceName}:${key}`,
          operation: liveKeySet.has(key) ? "update" : "create",
          secretValue: value,
        });
      } else {
        await upsertInstance.mutateAsync({
          project,
          env,
          instance: instanceName,
          values: { [key]: value },
        });
      }
      return true;
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to save instance secret",
      );
      return false;
    }
  };

  const deleteKey = (key: string) => {
    if (busy) return;
    if (canStage) {
      stageChange.mutate(
        {
          project,
          env,
          kind: "instanceSecret",
          name: `${instanceName}:${key}`,
          operation: "delete",
        },
        {
          onError: (err) =>
            toast.error(
              err instanceof Error
                ? err.message
                : "Failed to remove instance secret",
            ),
        },
      );
      return;
    }
    removeInstance.mutate(
      { project, env, instance: instanceName, key },
      {
        onError: (err) =>
          toast.error(
            err instanceof Error
              ? err.message
              : "Failed to delete instance secret",
          ),
      },
    );
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const k = newKey.trim();
    if (!k || !newVal) return;
    const ok = await saveKey(k, newVal);
    if (ok) {
      setNewKey("");
      setNewVal("");
      setShowNewVal(false);
      newKeyRef.current?.focus();
    }
  };

  const handleSaveEdit = async () => {
    if (!editing?.value) return;
    const ok = await saveKey(editing.key, editing.value);
    if (ok) setEditing(null);
  };

  return (
    <SectionCard>
      <SectionCardHeader
        title="Instance secrets"
        description="Private to this instance. Injected automatically and overrides environment or project keys of the same name."
      />
      <SectionCardContent className="p-0">
        <div className="divide-y divide-border text-xs">
          {rows.map(({ secretKey, stagedOp }) => {
            const isEditing = editing?.key === secretKey.key;
            return (
              <div
                key={secretKey.key}
                data-testid="instance-secret-row"
                data-secret-key={secretKey.key}
                data-staged-op={stagedOp}
                className={cn(
                  "grid min-h-10 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_72px] items-center gap-3 px-4 py-2 transition-colors",
                  stagedRowClasses(stagedOp),
                )}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={cn(
                      "truncate font-mono font-medium text-foreground",
                      stagedOp === "delete" && "line-through",
                    )}
                  >
                    {secretKey.key}
                  </span>
                  {stagedOp && (
                    <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
                      {stagedLabel(stagedOp)}
                    </span>
                  )}
                </div>

                <div className="min-w-0">
                  {isEditing && editing ? (
                    <div className="relative flex items-center">
                      <input
                        ref={editValRef}
                        type={editing.showValue ? "text" : "password"}
                        value={editing.value}
                        onChange={(e) =>
                          setEditing({ ...editing, value: e.target.value })
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleSaveEdit();
                          } else if (e.key === "Escape") {
                            setEditing(null);
                          }
                        }}
                        disabled={busy}
                        placeholder="New value"
                        aria-label={`Rotate ${secretKey.key}`}
                        className="h-7 w-full min-w-0 rounded border border-border-strong bg-card pr-7 pl-2 font-mono text-xs text-foreground outline-none focus:border-ring"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setEditing({
                            ...editing,
                            showValue: !editing.showValue,
                          })
                        }
                        aria-label={
                          editing.showValue ? "Hide value" : "Show value"
                        }
                        className="absolute right-1.5 cursor-pointer text-muted-foreground hover:text-foreground"
                      >
                        {editing.showValue ? (
                          <EyeSlash className="size-3.5" weight="regular" />
                        ) : (
                          <Eye className="size-3.5" weight="regular" />
                        )}
                      </button>
                    </div>
                  ) : (
                    <span className="font-mono text-muted-foreground select-none">
                      ••••••••
                    </span>
                  )}
                </div>

                <div className="flex items-center justify-end gap-0.5">
                  {isEditing ? (
                    <>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        isDisabled={!editing?.value || busy}
                        aria-label={`Save ${secretKey.key}`}
                        onPress={() => {
                          void handleSaveEdit();
                        }}
                      >
                        {busy ? (
                          <Spinner className="size-3.5" />
                        ) : (
                          <Check className="size-3.5" weight="bold" />
                        )}
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        isDisabled={busy}
                        aria-label="Cancel"
                        onPress={() => setEditing(null)}
                      >
                        <X className="size-3.5" weight="regular" />
                      </Button>
                    </>
                  ) : (
                    <>
                      <CopyButton
                        value={secretKey.key}
                        title={`Copy ${secretKey.key}`}
                      />
                      {canManage && stagedOp !== "delete" && (
                        <>
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={`Rotate ${secretKey.key}`}
                            className="text-muted-foreground hover:text-foreground"
                            onPress={() =>
                              setEditing({
                                key: secretKey.key,
                                value: "",
                                showValue: false,
                              })
                            }
                          >
                            <PencilSimple
                              className="size-3.5"
                              weight="regular"
                            />
                          </Button>
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={`Delete ${secretKey.key}`}
                            className="text-muted-foreground hover:text-destructive"
                            onPress={() => deleteKey(secretKey.key)}
                          >
                            <Trash className="size-3.5" weight="regular" />
                          </Button>
                        </>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}

          {canManage && (
            <form
              onSubmit={handleAdd}
              className="grid min-h-10 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_72px] items-center gap-3 bg-surface/35 px-4 py-2 transition-colors focus-within:bg-surface/75"
            >
              <div className="flex min-w-0 items-center gap-2">
                <Plus
                  weight="regular"
                  className="size-3.5 shrink-0 text-muted-foreground/70"
                />
                <input
                  ref={newKeyRef}
                  type="text"
                  value={newKey}
                  onChange={(e) => setNewKey(e.target.value)}
                  disabled={busy}
                  placeholder="NEW_SECRET"
                  aria-label="New instance secret key"
                  data-testid="instance-secret-key"
                  className="h-7 w-full min-w-0 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60"
                />
              </div>

              <div className="relative flex items-center">
                <input
                  type={showNewVal ? "text" : "password"}
                  value={newVal}
                  onChange={(e) => setNewVal(e.target.value)}
                  disabled={busy}
                  placeholder="Value"
                  aria-label="New instance secret value"
                  data-testid="instance-secret-value"
                  className="h-7 w-full min-w-0 bg-transparent pr-6 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60"
                />
                <button
                  type="button"
                  onClick={() => setShowNewVal((v) => !v)}
                  aria-label={showNewVal ? "Hide value" : "Show value"}
                  className="absolute right-0.5 cursor-pointer text-muted-foreground hover:text-foreground"
                >
                  {showNewVal ? (
                    <EyeSlash className="size-3.5" weight="regular" />
                  ) : (
                    <Eye className="size-3.5" weight="regular" />
                  )}
                </button>
              </div>

              <div className="flex items-center justify-end">
                <Button
                  type="submit"
                  size="xs"
                  variant={newKey.trim() && newVal ? "default" : "ghost"}
                  isDisabled={!newKey.trim() || !newVal || busy}
                  data-testid="instance-secret-save"
                >
                  {busy ? <Spinner className="size-3" /> : "Add"}
                </Button>
              </div>
            </form>
          )}
        </div>
      </SectionCardContent>
    </SectionCard>
  );
}
