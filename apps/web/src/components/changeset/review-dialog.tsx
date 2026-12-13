import {
  Button,
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  MonoChip,
  ScrollArea,
  Spinner,
  StatusBadge,
  type StatusTone,
} from "@moonrake/ui";
import {
  ArrowRight,
  LockSimple,
  RocketLaunch,
  Trash,
  User,
} from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { changesetUtils } from "./utils";

export interface ChangesetReviewDialogProps {
  project: string;
  env: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const KIND_ORDER: readonly api.StagedChangeKind[] = [
  "component",
  "instance",
  "environment",
  "secret",
];

const KIND_LABELS: Record<api.StagedChangeKind, string> = {
  component: "Components",
  instance: "Instances",
  environment: "Environment",
  secret: "Secrets",
};

const KIND_SINGULAR: Record<api.StagedChangeKind, string> = {
  component: "component",
  instance: "instance",
  environment: "environment",
  secret: "secret",
};

const OP_LABELS: Record<api.StagedChangeOp, string> = {
  create: "Create",
  update: "Update",
  delete: "Delete",
};

const OP_TONES: Record<api.StagedChangeOp, StatusTone> = {
  create: "success",
  update: "warning",
  delete: "critical",
};

export function ChangesetReviewDialog({
  project,
  env,
  open,
  onOpenChange,
}: ChangesetReviewDialogProps) {
  const can = useCan(project, env);
  const canRead = can("changesets.read");
  const canWrite = can("changesets.write");

  const changesetQuery = useQuery({
    ...api.changesets.get(project, env),
    enabled: open && Boolean(project && env && canRead),
  });
  const componentsQuery = useQuery({
    ...api.components.list(project),
    enabled: open && Boolean(project),
  });
  const instancesQuery = useQuery({
    ...api.instances.list(project, env),
    enabled: open && Boolean(project && env),
  });
  const environmentsQuery = useQuery({
    ...api.environments.list(project),
    enabled: open && Boolean(project),
  });
  const secretsQuery = useQuery({
    ...api.secrets.list(project, env),
    enabled: open && Boolean(project && env && can("secrets.list")),
  });

  const discardChange = useMutation(api.changesets.discardChange);
  const discardAll = useMutation(api.changesets.discardAll);
  const deployChangeset = useMutation(api.changesets.deploy);

  const [discardingKey, setDiscardingKey] = useState<string | null>(null);

  const changes = useMemo(
    () => changesetQuery.data?.changes ?? [],
    [changesetQuery.data?.changes],
  );

  const componentsByName = useMemo(() => {
    const map = new Map<string, api.Component>();
    for (const c of componentsQuery.data ?? []) {
      map.set(c.name, c);
    }
    return map;
  }, [componentsQuery.data]);

  const instancesByName = useMemo(() => {
    const map = new Map<string, api.Instance>();
    for (const i of instancesQuery.data ?? []) {
      map.set(i.name, i);
    }
    return map;
  }, [instancesQuery.data]);

  const liveEnvironment = useMemo(
    () => (environmentsQuery.data ?? []).find((e) => e.name === env),
    [environmentsQuery.data, env],
  );

  const secretsByName = useMemo(() => {
    const map = new Map<string, api.EnvSecret>();
    for (const s of secretsQuery.data ?? []) {
      map.set(s.name, s);
    }
    return map;
  }, [secretsQuery.data]);

  const grouped = useMemo(() => {
    const groups: { kind: api.StagedChangeKind; items: api.StagedChange[] }[] =
      [];
    for (const kind of KIND_ORDER) {
      const items = changes
        .filter((c) => c.kind === kind)
        .sort((a, b) => a.name.localeCompare(b.name));
      if (items.length > 0) {
        groups.push({ kind, items });
      }
    }
    return groups;
  }, [changes]);

  const handleDiscardItem = async (change: api.StagedChange) => {
    const key = `${change.kind}:${change.name}`;
    setDiscardingKey(key);
    try {
      const updated = await discardChange.mutateAsync({
        project,
        env,
        kind: change.kind,
        name: change.name,
      });
      toast.success(`Discarded staged change for ${change.name}`);
      if (updated.changes.length === 0) {
        onOpenChange(false);
      }
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to discard change",
      );
    } finally {
      setDiscardingKey(null);
    }
  };

  const handleDiscardAll = async () => {
    try {
      await discardAll.mutateAsync({ project, env });
      toast.success("Discarded all staged changes");
      onOpenChange(false);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to discard changeset",
      );
    }
  };

  const handleDeploy = async () => {
    try {
      const res = await deployChangeset.mutateAsync({ project, env });
      toast.success(
        `Deployed ${res.applied} ${res.applied === 1 ? "change" : "changes"}`,
      );
      onOpenChange(false);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to deploy changeset",
      );
    }
  };

  const busy = discardAll.isPending || deployChangeset.isPending;
  const count = changes.length;

  return (
    <Dialog
      isOpen={open}
      onOpenChange={onOpenChange}
      className="sm:max-w-2xl"
    >
      <div
        className="flex max-h-[82vh] flex-col gap-4"
        data-testid="changeset-review-dialog"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>Review staged changes</DialogTitle>
            <MonoChip tone="accent">{env}</MonoChip>
            <MonoChip tone="muted">{count}</MonoChip>
          </div>
          <DialogDescription>
            Pending changes are shared across your team in this environment
            until deployed or discarded.
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="-mx-5 max-h-[55vh] px-5">
          {count === 0 ? (
            <EmptyState
              compact
              title="No staged changes"
              description="All changes in this environment have been deployed or discarded."
            />
          ) : (
            <div className="space-y-5 pb-1">
              {grouped.map((group) => (
                <section key={group.kind} className="space-y-2">
                  <div className="flex items-center gap-2">
                    <h3 className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/85">
                      {KIND_LABELS[group.kind]}
                    </h3>
                    <span className="font-mono text-[10.5px] text-muted-foreground/60">
                      {group.items.length}
                    </span>
                  </div>

                  <div className="divide-y divide-border overflow-hidden rounded-[8px] border border-border bg-card">
                    {group.items.map((change) => {
                      const itemKey = `${change.kind}:${change.name}`;
                      const isDiscarding = discardingKey === itemKey;
                      const rows = changesetUtils.buildDiffRows({
                        change,
                        liveComponent:
                          change.kind === "component"
                            ? componentsByName.get(change.name)
                            : undefined,
                        liveInstance:
                          change.kind === "instance"
                            ? instancesByName.get(change.name)
                            : undefined,
                        liveEnvironment:
                          change.kind === "environment"
                            ? liveEnvironment
                            : undefined,
                        liveSecret:
                          change.kind === "secret"
                            ? secretsByName.get(change.name)
                            : undefined,
                      });
                      const relativeTime = changesetUtils.formatRelativeTime(
                        change.updatedAt,
                      );

                      return (
                        <div
                          key={itemKey}
                          data-testid="changeset-item"
                          data-kind={change.kind}
                          data-name={change.name}
                          data-operation={change.operation}
                          className="space-y-2.5 px-4 py-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              <StatusBadge
                                tone={OP_TONES[change.operation]}
                                size="sm"
                              >
                                {OP_LABELS[change.operation]}
                              </StatusBadge>
                              <span className="truncate font-mono text-xs font-medium text-foreground">
                                {change.name}
                              </span>
                              <span className="text-[11px] text-muted-foreground">
                                {KIND_SINGULAR[change.kind]}
                              </span>
                            </div>

                            <div className="flex items-center gap-2.5">
                              {(change.actor || relativeTime) && (
                                <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                                  {change.actor && (
                                    <>
                                      <User
                                        className="size-3 text-muted-foreground/75"
                                        weight="regular"
                                      />
                                      <span className="font-mono">
                                        {change.actor}
                                      </span>
                                    </>
                                  )}
                                  {change.actor && relativeTime && (
                                    <span className="text-muted-foreground/40">
                                      &middot;
                                    </span>
                                  )}
                                  {relativeTime && <span>{relativeTime}</span>}
                                </span>
                              )}

                              {canWrite && (
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label={`Discard ${change.kind} ${change.name}`}
                                  isDisabled={busy || isDiscarding}
                                  onPress={() => void handleDiscardItem(change)}
                                  data-testid="changeset-discard-item"
                                  className="text-muted-foreground hover:text-destructive"
                                >
                                  {isDiscarding ? (
                                    <Spinner className="size-3" />
                                  ) : (
                                    <Trash
                                      className="size-3.5"
                                      weight="regular"
                                    />
                                  )}
                                </Button>
                              )}
                            </div>
                          </div>

                          {rows.length > 0 && (
                            <div className="divide-y divide-border/60 rounded-[6px] border border-border/70 bg-surface/65 font-mono text-[11.5px]">
                              {rows.map((row) => (
                                <div
                                  key={`${itemKey}-${row.field}`}
                                  className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-3 py-1.5"
                                >
                                  <span className="shrink-0 text-muted-foreground">
                                    {row.field}
                                  </span>
                                  <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-right">
                                    {row.before !== undefined && (
                                      <span className="max-w-56 truncate text-muted-foreground/75 line-through">
                                        {row.before}
                                      </span>
                                    )}
                                    {row.before !== undefined &&
                                      row.after !== undefined && (
                                        <ArrowRight
                                          className="size-3 shrink-0 text-muted-foreground/60"
                                          weight="regular"
                                        />
                                      )}
                                    {row.after !== undefined && (
                                      <span
                                        className={
                                          row.masked
                                            ? "inline-flex items-center gap-1 tracking-widest text-muted-foreground select-none"
                                            : "max-w-64 truncate text-foreground"
                                        }
                                      >
                                        {row.masked && (
                                          <LockSimple
                                            className="size-3 shrink-0 text-muted-foreground/80"
                                            weight="regular"
                                          />
                                        )}
                                        {row.after}
                                      </span>
                                    )}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          )}
        </ScrollArea>

        <DialogFooter className="items-center sm:justify-between">
          {canWrite ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                isDisabled={busy || count === 0}
                onPress={() => void handleDiscardAll()}
                className="text-muted-foreground hover:text-destructive"
              >
                {discardAll.isPending && <Spinner className="size-3.5" />}
                Discard all
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onPress={() => onOpenChange(false)}
                >
                  Close
                </Button>
                <Button
                  type="button"
                  size="sm"
                  isDisabled={busy || count === 0}
                  onPress={() => void handleDeploy()}
                  data-testid="changeset-review-deploy-button"
                >
                  {deployChangeset.isPending ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <RocketLaunch className="size-3.5" weight="regular" />
                  )}
                  Deploy {count} {count === 1 ? "change" : "changes"}
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                Read-only preview — Editors and Admins can deploy staged
                changes.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onPress={() => onOpenChange(false)}
              >
                Close
              </Button>
            </>
          )}
        </DialogFooter>
      </div>
    </Dialog>
  );
}
