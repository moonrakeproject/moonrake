import {
  Button,
  Checkbox,
  Dialog,
  DialogClose,
  DialogTitle,
  EmptyState,
  Skeleton,
  Spinner,
} from "@moonrake/ui";
import {
  ArrowRight,
  CaretDown,
  CaretRight,
  LockSimple,
  RocketLaunch,
  Trash,
  Warning,
  X,
} from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { ChangesetReviewBannerSlot } from "@/extensions";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { cn } from "@/lib/utils";
import { changesetReview, type ReviewItem } from "./review-model";
import { changesetUtils, type DiffRow } from "./utils";

export interface ChangesetReviewDialogProps {
  project: string;
  env: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

type ReviewVariant = "minimal-list" | "flat-feed" | "quiet-split";

const REVIEW_VARIANTS: readonly {
  readonly id: ReviewVariant;
  readonly label: string;
}[] = [
  { id: "minimal-list", label: "A. Minimal List" },
  { id: "flat-feed", label: "B. Flat Feed" },
  { id: "quiet-split", label: "C. Quiet Split" },
];

const KIND_ORDER: readonly api.StagedChangeKind[] = [
  "component",
  "instance",
  "environment",
  "secret",
  "instanceSecret",
];

const KIND_LABELS: Record<api.StagedChangeKind, string> = {
  component: "Components",
  instance: "Instances",
  environment: "Environment",
  secret: "Secrets",
  instanceSecret: "Instance secrets",
};

const OP_GLYPHS: Record<api.StagedChangeOp, string> = {
  create: "+",
  update: "~",
  delete: "−",
};

const OP_GLYPH_CLASSES: Record<api.StagedChangeOp, string> = {
  create: "text-severity-success-text",
  update: "text-severity-warning-text",
  delete: "text-severity-critical-text",
};

const OP_WORDS: Record<api.StagedChangeOp, string> = {
  create: "Added",
  update: "Updated",
  delete: "Deleted",
};

interface DisplayReviewItem extends ReviewItem {
  readonly displayName?: string;
}

function readPatchDisplayName(
  patch: Record<string, unknown> | undefined,
): string | undefined {
  if (!patch) return undefined;
  const val = patch.displayName;
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function hasDistinctDisplayName(item: DisplayReviewItem): boolean {
  return Boolean(
    item.displayName &&
      item.displayName.toLowerCase() !== item.change.name.toLowerCase(),
  );
}

function buildSampleReviewItems(env: string): DisplayReviewItem[] {
  const now = Date.now();
  const minsAgo = (m: number) => new Date(now - m * 60_000).toISOString();

  const items: {
    kind: api.StagedChangeKind;
    name: string;
    operation: api.StagedChangeOp;
    actor: string;
    updatedAt: string;
    displayName?: string;
    rows: DiffRow[];
  }[] = [
    {
      kind: "component",
      name: "primary-postgres",
      displayName: "Primary Postgres",
      operation: "create",
      actor: "fahad",
      updatedAt: minsAgo(2),
      rows: [
        { field: "plugin", after: "postgres/database" },
        { field: "provider", after: "cnpg" },
        { field: "engineVersion", after: "16.4" },
        { field: "storageGi", after: "50" },
        { field: "instances", after: "3" },
        {
          field: "backupBucket",
          after: "s3://moonrake-prod-backups/eu-central-1/primary-postgres",
        },
      ],
    },
    {
      kind: "component",
      name: "api",
      displayName: "API Gateway",
      operation: "update",
      actor: "fahad",
      updatedAt: minsAgo(4),
      rows: [
        { field: "port", before: "8080", after: "3000" },
        { field: "replicas", before: "1", after: "3" },
        { field: "source.tag", before: "v1.4.2", after: "v1.5.0" },
        {
          field: "source.image",
          before: "ghcr.io/moonrake/api-gateway:v1.4.2-alpine",
          after: "ghcr.io/moonrake/api-gateway:v1.5.0-distroless",
        },
        {
          field: "env.DATABASE_URL",
          after: "primary-postgres.CONNECTION_URI",
        },
        { field: "env.LEGACY_RPC_HOST", before: "rpc.internal:9000" },
      ],
    },
    {
      kind: "component",
      name: "web",
      displayName: "Web Frontend",
      operation: "update",
      actor: "alice",
      updatedAt: minsAgo(9),
      rows: [
        { field: "name", before: "Frontend", after: "Web Frontend" },
        { field: "healthCheck.path", before: "/health", after: "/readyz" },
        { field: "resources.memory", before: "256Mi", after: "512Mi" },
      ],
    },
    {
      kind: "component",
      name: "analytics-worker",
      displayName: "Analytics Worker",
      operation: "create",
      actor: "alice",
      updatedAt: minsAgo(14),
      rows: [
        { field: "source.repo", after: "moonrake/analytics-worker" },
        {
          field: "source.image",
          after: "ghcr.io/moonrake/analytics-worker:latest",
        },
        { field: "port", after: "9090" },
        { field: "replicas", after: "2" },
      ],
    },
    {
      kind: "component",
      name: "legacy-cron",
      displayName: "Legacy Cron",
      operation: "delete",
      actor: "fahad",
      updatedAt: minsAgo(18),
      rows: [],
    },
    {
      kind: "instance",
      name: "primary-postgres",
      displayName: "Primary Postgres",
      operation: "update",
      actor: "fahad",
      updatedAt: minsAgo(1),
      rows: [
        { field: "instances", before: "3", after: "1" },
        { field: "storageGi", before: "50", after: "20" },
      ],
    },
    {
      kind: "instance",
      name: "api",
      displayName: "API Gateway",
      operation: "update",
      actor: "fahad",
      updatedAt: minsAgo(3),
      rows: [
        { field: "replicas", before: "2", after: "4" },
        { field: "env.LOG_LEVEL", before: "info", after: "debug" },
        { field: "env.ENABLE_TRACING", after: "true" },
        { field: "env.DEBUG_SQL", before: "1" },
      ],
    },
    {
      kind: "environment",
      name: env || "staging",
      displayName: env ? env[0]?.toUpperCase() + env.slice(1) : "Staging",
      operation: "update",
      actor: "alice",
      updatedAt: minsAgo(6),
      rows: [
        { field: "NODE_ENV", before: "development", after: "staging" },
        {
          field: "PUBLIC_APP_URL",
          before: "https://old-staging.moonrake.internal/app",
          after: "https://staging.moonrake.dev",
        },
        { field: "FEATURE_FLAGS", after: "selective-deploy,v2-diff" },
        { field: "OLD_TELEMETRY_ENDPOINT", before: "http://metrics:4318" },
      ],
    },
    {
      kind: "secret",
      name: "STRIPE_WEBHOOK_SECRET",
      operation: "create",
      actor: "fahad",
      updatedAt: minsAgo(5),
      rows: [
        { field: "STRIPE_WEBHOOK_SECRET", after: "••••••••", masked: true },
      ],
    },
    {
      kind: "secret",
      name: "JWT_SIGNING_KEY",
      operation: "update",
      actor: "alice",
      updatedAt: minsAgo(11),
      rows: [
        {
          field: "JWT_SIGNING_KEY",
          before: "••••••••",
          after: "••••••••",
          masked: true,
        },
      ],
    },
    {
      kind: "secret",
      name: "OLD_SENDGRID_KEY",
      operation: "delete",
      actor: "fahad",
      updatedAt: minsAgo(20),
      rows: [{ field: "OLD_SENDGRID_KEY", before: "••••••••", masked: true }],
    },
    {
      kind: "instanceSecret",
      name: "primary-postgres:SUPERUSER_PASSWORD",
      operation: "create",
      actor: "fahad",
      updatedAt: minsAgo(1),
      rows: [
        {
          field: "SUPERUSER_PASSWORD",
          after: "••••••••",
          masked: true,
        },
      ],
    },
  ];

  return items.map((entry) => ({
    key: `${entry.kind}:${entry.name}`,
    displayName: entry.displayName,
    change: {
      kind: entry.kind,
      name: entry.name,
      operation: entry.operation,
      actor: entry.actor,
      updatedAt: entry.updatedAt,
    },
    rows: entry.rows,
    counts: changesetReview.countDiffRows(entry.rows),
  }));
}

// ─── Calm Diff Table ────────────────────────────────────────────────

interface DiffListArgs {
  rows: readonly DiffRow[];
  itemKey: string;
  operation: api.StagedChangeOp;
}

function DiffList({ rows, itemKey, operation }: DiffListArgs) {
  if (rows.length === 0) {
    if (operation === "delete") {
      return (
        <p className="py-2 text-xs text-muted-foreground">
          Will be permanently removed on deploy.
        </p>
      );
    }
    return null;
  }

  return (
    <div className="divide-y divide-border/45 text-[12px]">
      {rows.map((row) => {
        const kind = changesetReview.classifyDiffRow(row);
        const inline = changesetReview.isInlineScalarDiff(row);

        return (
          <div
            key={`${itemKey}-${row.field}`}
            className="grid grid-cols-1 gap-1 py-1.5 sm:grid-cols-[minmax(120px,180px)_minmax(0,1fr)] sm:gap-4"
          >
            <span className="truncate font-mono text-[11.5px] text-muted-foreground">
              {row.field}
            </span>

            <div className="min-w-0 font-mono text-[11.5px] leading-relaxed">
              {row.masked ? (
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <LockSimple className="size-3 shrink-0" weight="regular" />
                  <span className="tracking-widest">••••••••</span>
                  <span className="font-sans text-[11px] text-muted-foreground/75">
                    {kind === "added"
                      ? "added"
                      : kind === "removed"
                        ? "removed"
                        : "rotated"}
                  </span>
                </span>
              ) : inline ? (
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <span className="text-muted-foreground break-all">
                    {row.before}
                  </span>
                  <ArrowRight
                    className="size-3 shrink-0 text-muted-foreground/50"
                    weight="regular"
                    aria-hidden="true"
                  />
                  <span className="text-foreground break-all">{row.after}</span>
                </span>
              ) : kind === "added" ? (
                <span className="flex items-start gap-1.5 text-foreground">
                  <span className="shrink-0 text-severity-success-text select-none">
                    +
                  </span>
                  <span className="min-w-0 break-all">{row.after}</span>
                </span>
              ) : kind === "removed" ? (
                <span className="flex items-start gap-1.5 text-muted-foreground">
                  <span className="shrink-0 text-severity-critical-text select-none">
                    −
                  </span>
                  <span className="min-w-0 break-all">{row.before}</span>
                </span>
              ) : (
                <div className="space-y-0.5">
                  {row.before !== undefined && (
                    <div className="flex items-start gap-1.5 text-muted-foreground">
                      <span className="shrink-0 text-severity-critical-text select-none">
                        −
                      </span>
                      <span className="min-w-0 break-all">{row.before}</span>
                    </div>
                  )}
                  {row.after !== undefined && (
                    <div className="flex items-start gap-1.5 text-foreground">
                      <span className="shrink-0 text-severity-success-text select-none">
                        +
                      </span>
                      <span className="min-w-0 break-all">{row.after}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ─── Variant Switcher Strip (temporary) ─────────────────────────────

interface VariantSwitcherBarArgs {
  variant: ReviewVariant;
  onChange: (next: ReviewVariant) => void;
  useSampleData: boolean;
  onToggleSampleData: () => void;
}

function VariantSwitcherBar({
  variant,
  onChange,
  useSampleData,
  onToggleSampleData,
}: VariantSwitcherBarArgs) {
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-surface/70 px-5 py-1.5">
      <button
        type="button"
        onClick={onToggleSampleData}
        className={cn(
          "cursor-pointer rounded border px-1.5 py-0.5 font-mono text-[10.5px] transition-colors",
          useSampleData
            ? "border-severity-info/40 bg-severity-info/12 text-severity-info-text"
            : "border-border bg-background/60 text-muted-foreground hover:text-foreground",
        )}
      >
        {useSampleData ? "Mock 12" : "Live"}
      </button>
      <div className="inline-flex items-center gap-0.5 rounded-md border border-border bg-background/60 p-0.5">
        {REVIEW_VARIANTS.map((opt) => (
          <button
            key={opt.id}
            type="button"
            onClick={() => onChange(opt.id)}
            className={cn(
              "cursor-pointer rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
              variant === opt.id
                ? "bg-popover text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.08)] ring-1 ring-border/70"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function ReviewLoadingState() {
  return (
    <div className="space-y-3 p-5">
      {[0, 1, 2].map((idx) => (
        <div key={idx} className="flex items-center justify-between py-2">
          <div className="flex items-center gap-2.5">
            <Skeleton className="size-4 rounded" />
            <Skeleton className="h-4 w-36 rounded" />
          </div>
          <Skeleton className="h-3.5 w-16 rounded" />
        </div>
      ))}
    </div>
  );
}

// ─── Main Dialog ────────────────────────────────────────────────────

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

  const [variant, setVariant] = useState<ReviewVariant>("minimal-list");
  const [useSampleData, setUseSampleData] = useState(true);
  const [sampleItems, setSampleItems] = useState<DisplayReviewItem[]>(() =>
    buildSampleReviewItems(env),
  );
  const [discardingKey, setDiscardingKey] = useState<string | null>(null);
  const [confirmDiscardAll, setConfirmDiscardAll] = useState(false);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [initializedExpansion, setInitializedExpansion] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [excludedKeys, setExcludedKeys] = useState<Set<string>>(
    () => new Set(),
  );

  useEffect(() => {
    if (!open) {
      setExpandedKeys(new Set());
      setInitializedExpansion(false);
      setSelectedKey(null);
      setExcludedKeys(new Set());
      setConfirmDiscardAll(false);
    } else {
      setSampleItems(buildSampleReviewItems(env));
    }
  }, [open, env]);

  useEffect(() => {
    if (!confirmDiscardAll) return;
    const timer = window.setTimeout(() => setConfirmDiscardAll(false), 5000);
    return () => window.clearTimeout(timer);
  }, [confirmDiscardAll]);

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
    const map = new Map<string, api.SecretKey>();
    for (const s of secretsQuery.data ?? []) {
      map.set(s.key, s);
    }
    return map;
  }, [secretsQuery.data]);

  const liveItems = useMemo<DisplayReviewItem[]>(() => {
    const out: DisplayReviewItem[] = [];
    for (const kind of KIND_ORDER) {
      const kindChanges = changes
        .filter((c) => c.kind === kind)
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const change of kindChanges) {
        const liveComponent =
          change.kind === "component" || change.kind === "instance"
            ? componentsByName.get(change.name)
            : undefined;
        const rows = changesetUtils.buildDiffRows({
          change,
          liveComponent:
            change.kind === "component" ? liveComponent : undefined,
          liveInstance:
            change.kind === "instance"
              ? instancesByName.get(change.name)
              : undefined,
          liveEnvironment:
            change.kind === "environment" ? liveEnvironment : undefined,
          liveSecret:
            change.kind === "secret"
              ? secretsByName.get(change.name)
              : undefined,
        });
        const displayName =
          change.kind === "component"
            ? (readPatchDisplayName(change.patch) ??
              liveComponent?.spec.displayName)
            : change.kind === "environment"
              ? (readPatchDisplayName(change.patch) ??
                liveEnvironment?.spec.displayName)
              : change.kind === "instance"
                ? liveComponent?.spec.displayName
                : undefined;

        out.push({
          key: `${change.kind}:${change.name}`,
          change,
          rows,
          counts: changesetReview.countDiffRows(rows),
          displayName,
        });
      }
    }
    return out;
  }, [
    changes,
    componentsByName,
    instancesByName,
    liveEnvironment,
    secretsByName,
  ]);

  const allItems = useSampleData ? sampleItems : liveItems;
  const count = allItems.length;

  useEffect(() => {
    if (!open || count === 0 || initializedExpansion) return;
    setInitializedExpansion(true);
    if (count <= 2) {
      setExpandedKeys(new Set(allItems.map((i) => i.key)));
    }
  }, [open, count, initializedExpansion, allItems]);

  const grouped = useMemo(() => {
    const groups: { kind: api.StagedChangeKind; items: DisplayReviewItem[] }[] =
      [];
    for (const kind of KIND_ORDER) {
      const items = allItems.filter((item) => item.change.kind === kind);
      if (items.length > 0) groups.push({ kind, items });
    }
    return groups;
  }, [allItems]);

  const activeItemKey = useMemo(() => {
    if (selectedKey && allItems.some((item) => item.key === selectedKey)) {
      return selectedKey;
    }
    return allItems[0]?.key ?? null;
  }, [selectedKey, allItems]);

  const activeItem = useMemo(
    () => allItems.find((item) => item.key === activeItemKey),
    [allItems, activeItemKey],
  );

  // Selective deploy state
  const canSelect = canWrite && count > 1;
  const includedItems = useMemo(
    () =>
      canSelect
        ? allItems.filter((item) => !excludedKeys.has(item.key))
        : allItems,
    [allItems, canSelect, excludedKeys],
  );
  const includedCount = includedItems.length;
  const isPartialSelection = canSelect && includedCount < count;

  const excludedNewComponents = useMemo(() => {
    const set = new Set<string>();
    if (!canSelect) return set;
    for (const item of allItems) {
      if (
        item.change.kind === "component" &&
        item.change.operation === "create" &&
        excludedKeys.has(item.key)
      ) {
        set.add(item.change.name);
      }
    }
    return set;
  }, [allItems, canSelect, excludedKeys]);

  const dependencyWarningFor = (item: DisplayReviewItem): string | undefined => {
    if (!canSelect || excludedKeys.has(item.key)) return undefined;
    if (
      item.change.kind === "instance" &&
      excludedNewComponents.has(item.change.name)
    ) {
      return `Requires "${item.change.name}" component to be included.`;
    }
    if (item.change.kind === "instanceSecret") {
      const compName = item.change.name.split(":")[0];
      if (compName && excludedNewComponents.has(compName)) {
        return `Requires "${compName}" component to be included.`;
      }
    }
    return undefined;
  };

  const hasDependencyIssue = useMemo(
    () =>
      includedItems.some((item) => {
        if (!canSelect || excludedKeys.has(item.key)) return false;
        if (
          item.change.kind === "instance" &&
          excludedNewComponents.has(item.change.name)
        ) {
          return true;
        }
        if (item.change.kind === "instanceSecret") {
          const compName = item.change.name.split(":")[0];
          return Boolean(compName && excludedNewComponents.has(compName));
        }
        return false;
      }),
    [canSelect, excludedKeys, excludedNewComponents, includedItems],
  );

  const toggleItemInclude = (key: string) => {
    setExcludedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAllInclude = () => {
    if (includedCount === count) {
      setExcludedKeys(new Set(allItems.map((i) => i.key)));
    } else {
      setExcludedKeys(new Set());
    }
  };

  const toggleExpanded = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleDiscardItem = async (change: api.StagedChange) => {
    const key = `${change.kind}:${change.name}`;
    if (useSampleData) {
      setSampleItems((prev) => prev.filter((item) => item.key !== key));
      toast.info(`Removed mock change ${change.name}`);
      return;
    }
    setDiscardingKey(key);
    try {
      const updated = await discardChange.mutateAsync({
        project,
        env,
        kind: change.kind,
        name: change.name,
      });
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
    if (useSampleData) {
      setSampleItems([]);
      setConfirmDiscardAll(false);
      toast.info("Cleared mock changes (reopen to reset)");
      return;
    }
    try {
      await discardAll.mutateAsync({ project, env });
      setConfirmDiscardAll(false);
      onOpenChange(false);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to discard changeset",
      );
    }
  };

  const handleDeploy = async () => {
    if (useSampleData) {
      const deployedKeys = new Set(includedItems.map((i) => i.key));
      const remaining = sampleItems.length - includedItems.length;
      setSampleItems((prev) =>
        prev.filter((item) => !deployedKeys.has(item.key)),
      );
      setExcludedKeys(new Set());
      toast.success(
        `Mock deployed ${includedItems.length} ${includedItems.length === 1 ? "change" : "changes"}${remaining > 0 ? ` (${remaining} remain staged)` : ""}`,
      );
      return;
    }
    try {
      const res = await deployChangeset.mutateAsync({
        project,
        env,
        ...(isPartialSelection
          ? {
              changes: includedItems.map((item) => ({
                kind: item.change.kind,
                name: item.change.name,
              })),
            }
          : {}),
      });
      toast.success(
        `Deployed ${res.applied} ${res.applied === 1 ? "change" : "changes"}${res.remaining ? ` (${res.remaining} remain staged)` : ""}`,
      );
      setExcludedKeys(new Set());
      onOpenChange(false);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to deploy changeset",
      );
    }
  };

  const isInitialLoading =
    !useSampleData &&
    (changesetQuery.isPending ||
      (changes.length > 0 &&
        (componentsQuery.isPending ||
          instancesQuery.isPending ||
          environmentsQuery.isPending)));

  const busy = discardAll.isPending || deployChangeset.isPending;
  const deployCount = canSelect ? includedCount : count;
  const isSplit = variant === "quiet-split" && count > 1;

  return (
    <Dialog
      isOpen={open}
      onOpenChange={onOpenChange}
      showCloseButton={false}
      className={cn(
        "gap-0 overflow-hidden p-0 transition-[max-width] duration-200",
        count === 0
          ? "sm:max-w-md"
          : isSplit
            ? "sm:max-w-4xl"
            : variant === "minimal-list"
              ? "sm:max-w-xl"
              : "sm:max-w-2xl",
      )}
    >
      <div
        data-testid="changeset-review-dialog"
        className={cn(
          "flex min-h-0 flex-col",
          isSplit ? "h-[min(80vh,660px)]" : "max-h-[min(82vh,700px)]",
        )}
      >
        <VariantSwitcherBar
          variant={variant}
          onChange={setVariant}
          useSampleData={useSampleData}
          onToggleSampleData={() => {
            setUseSampleData((prev) => !prev);
            setExcludedKeys(new Set());
            setInitializedExpansion(false);
          }}
        />

        {/* Minimal Header */}
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <DialogTitle className="pr-0">Review changes</DialogTitle>
            <span className="font-mono text-xs text-muted-foreground">
              {env}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {canSelect && (
              <button
                type="button"
                onClick={toggleAllInclude}
                className="cursor-pointer text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                {includedCount === count ? "Unselect all" : "Select all"}
              </button>
            )}
            <DialogClose
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground hover:text-foreground"
            >
              <X className="size-4" weight="regular" />
              <span className="sr-only">Close</span>
            </DialogClose>
          </div>
        </header>

        {/* Body */}
        {isInitialLoading ? (
          <ReviewLoadingState />
        ) : count === 0 ? (
          <div className="p-6">
            <EmptyState
              compact
              title="No staged changes"
              description="Everything in this environment is up to date."
            />
          </div>
        ) : variant === "minimal-list" ? (
          /* ── A. Minimal List ── */
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <div className="space-y-5">
              {grouped.map((group) => (
                <section key={group.kind} className="space-y-1.5">
                  <h3 className="text-[11px] font-medium text-muted-foreground">
                    {KIND_LABELS[group.kind]}
                  </h3>

                  <div className="divide-y divide-border/60 rounded-lg border border-border bg-card/50">
                    {group.items.map((item) => {
                      const included = !excludedKeys.has(item.key);
                      const isExpanded = expandedKeys.has(item.key);
                      const hasDetails =
                        item.rows.length > 0 ||
                        item.change.operation === "delete";
                      const depWarn = dependencyWarningFor(item);
                      const isDiscarding = discardingKey === item.key;

                      return (
                        <div
                          key={item.key}
                          data-testid="changeset-item"
                          data-kind={item.change.kind}
                          data-name={item.change.name}
                          data-operation={item.change.operation}
                          className={cn(
                            "group/row transition-opacity",
                            canSelect && !included && "opacity-45",
                          )}
                        >
                          <div className="flex items-center gap-2.5 px-3 py-2">
                            {canSelect && (
                              <Checkbox
                                checked={included}
                                onChange={() => toggleItemInclude(item.key)}
                                aria-label={`Include ${item.change.kind} ${item.change.name} in deploy`}
                              />
                            )}

                            <button
                              type="button"
                              disabled={!hasDetails}
                              onClick={() => toggleExpanded(item.key)}
                              aria-expanded={hasDetails ? isExpanded : undefined}
                              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left disabled:cursor-default"
                            >
                              <span
                                className={cn(
                                  "w-3 shrink-0 font-mono text-xs font-semibold",
                                  OP_GLYPH_CLASSES[item.change.operation],
                                )}
                                aria-hidden="true"
                              >
                                {OP_GLYPHS[item.change.operation]}
                              </span>
                              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                                {item.displayName ?? item.change.name}
                              </span>
                              <span className="shrink-0 text-[11.5px] text-muted-foreground/80">
                                {item.change.operation === "delete" &&
                                item.rows.length === 0
                                  ? "Remove"
                                  : item.rows.length > 0
                                    ? `${item.rows.length} ${item.rows.length === 1 ? "field" : "fields"}`
                                    : null}
                              </span>
                              {hasDetails && (
                                <span className="text-muted-foreground/60">
                                  {isExpanded ? (
                                    <CaretDown
                                      className="size-3.5"
                                      weight="regular"
                                    />
                                  ) : (
                                    <CaretRight
                                      className="size-3.5"
                                      weight="regular"
                                    />
                                  )}
                                </span>
                              )}
                            </button>

                            {canWrite && (
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                aria-label={`Discard ${item.change.kind} ${item.change.name}`}
                                isDisabled={busy || isDiscarding}
                                onPress={() =>
                                  void handleDiscardItem(item.change)
                                }
                                data-testid="changeset-discard-item"
                                className="text-muted-foreground/60 opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-destructive"
                              >
                                {isDiscarding ? (
                                  <Spinner className="size-3" />
                                ) : (
                                  <Trash className="size-3.5" weight="regular" />
                                )}
                              </Button>
                            )}
                          </div>

                          {depWarn && (
                            <div className="flex items-center gap-1.5 px-3 pb-2 text-[11.5px] text-severity-warning-text">
                              <Warning
                                className="size-3.5 shrink-0"
                                weight="regular"
                              />
                              <span>{depWarn}</span>
                            </div>
                          )}

                          {isExpanded && hasDetails && (
                            <div className="border-t border-border/50 bg-surface/40 px-4 py-2">
                              <DiffList
                                rows={item.rows}
                                itemKey={item.key}
                                operation={item.change.operation}
                              />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          </div>
        ) : variant === "flat-feed" ? (
          /* ── B. Flat Feed ── */
          <div className="min-h-0 flex-1 divide-y divide-border overflow-y-auto px-5">
            {allItems.map((item) => {
              const included = !excludedKeys.has(item.key);
              const depWarn = dependencyWarningFor(item);
              const isDiscarding = discardingKey === item.key;

              return (
                <article
                  key={item.key}
                  data-testid="changeset-item"
                  data-kind={item.change.kind}
                  data-name={item.change.name}
                  data-operation={item.change.operation}
                  className={cn(
                    "group/row py-4 transition-opacity",
                    canSelect && !included && "opacity-45",
                  )}
                >
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      {canSelect && (
                        <Checkbox
                          checked={included}
                          onChange={() => toggleItemInclude(item.key)}
                          aria-label={`Include ${item.change.kind} ${item.change.name} in deploy`}
                        />
                      )}
                      <span
                        className={cn(
                          "w-3 shrink-0 font-mono text-xs font-semibold",
                          OP_GLYPH_CLASSES[item.change.operation],
                        )}
                        aria-hidden="true"
                      >
                        {OP_GLYPHS[item.change.operation]}
                      </span>
                      <span className="truncate text-[13px] font-medium text-foreground">
                        {item.displayName ?? item.change.name}
                      </span>
                      {hasDistinctDisplayName(item) && (
                        <span className="hidden truncate font-mono text-[11px] text-muted-foreground sm:inline">
                          {item.change.name}
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <span className="text-[11px] text-muted-foreground/75">
                        {OP_WORDS[item.change.operation]}
                      </span>
                      {canWrite && (
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Discard ${item.change.kind} ${item.change.name}`}
                          isDisabled={busy || isDiscarding}
                          onPress={() => void handleDiscardItem(item.change)}
                          data-testid="changeset-discard-item"
                          className="text-muted-foreground/60 opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-destructive"
                        >
                          {isDiscarding ? (
                            <Spinner className="size-3" />
                          ) : (
                            <Trash className="size-3.5" weight="regular" />
                          )}
                        </Button>
                      )}
                    </div>
                  </div>

                  {depWarn && (
                    <div className="mb-2 flex items-center gap-1.5 pl-6 text-[11.5px] text-severity-warning-text">
                      <Warning className="size-3.5 shrink-0" weight="regular" />
                      <span>{depWarn}</span>
                    </div>
                  )}

                  <div className={cn(canSelect ? "pl-6" : "pl-5")}>
                    <DiffList
                      rows={item.rows}
                      itemKey={item.key}
                      operation={item.change.operation}
                    />
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          /* ── C. Quiet Split ── */
          <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[232px_minmax(0,1fr)]">
            <aside
              aria-label="Staged changes"
              className="flex min-h-0 flex-col overflow-y-auto border-b border-border bg-surface/30 p-3 md:border-r md:border-b-0"
            >
              <div className="space-y-4">
                {grouped.map((group) => (
                  <div key={group.kind} className="space-y-0.5">
                    <p className="px-2 pb-1 text-[11px] font-medium text-muted-foreground/80">
                      {KIND_LABELS[group.kind]}
                    </p>
                    {group.items.map((item) => {
                      const active = activeItemKey === item.key;
                      const included = !excludedKeys.has(item.key);
                      return (
                        <div
                          key={item.key}
                          className={cn(
                            "flex items-center gap-2 rounded-md px-2 py-1.5 transition-colors",
                            active
                              ? "bg-card text-foreground ring-1 ring-border/70"
                              : "text-muted-foreground hover:bg-muted/40 hover:text-foreground",
                            canSelect && !included && "opacity-45",
                          )}
                        >
                          {canSelect && (
                            <Checkbox
                              checked={included}
                              onChange={() => toggleItemInclude(item.key)}
                              aria-label={`Include ${item.change.kind} ${item.change.name} in deploy`}
                            />
                          )}
                          <button
                            type="button"
                            onClick={() => setSelectedKey(item.key)}
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                          >
                            <span
                              className={cn(
                                "w-3 shrink-0 font-mono text-xs font-semibold",
                                OP_GLYPH_CLASSES[item.change.operation],
                              )}
                              aria-hidden="true"
                            >
                              {OP_GLYPHS[item.change.operation]}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-xs font-medium">
                              {item.displayName ?? item.change.name}
                            </span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </aside>

            <div className="min-h-0 overflow-y-auto p-5">
              {activeItem && (
                <article
                  data-testid="changeset-item"
                  data-kind={activeItem.change.kind}
                  data-name={activeItem.change.name}
                  data-operation={activeItem.change.operation}
                  className={cn(
                    "space-y-4 transition-opacity",
                    canSelect &&
                      excludedKeys.has(activeItem.key) &&
                      "opacity-50",
                  )}
                >
                  <div className="flex items-start justify-between gap-3 border-b border-border pb-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span
                          className={cn(
                            "font-mono text-xs font-semibold",
                            OP_GLYPH_CLASSES[activeItem.change.operation],
                          )}
                        >
                          {OP_WORDS[activeItem.change.operation]}
                        </span>
                        <h3 className="truncate text-sm font-medium text-foreground">
                          {activeItem.displayName ?? activeItem.change.name}
                        </h3>
                      </div>
                      {hasDistinctDisplayName(activeItem) && (
                        <p className="font-mono text-[11.5px] text-muted-foreground">
                          {activeItem.change.name}
                        </p>
                      )}
                    </div>

                    {canWrite && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-label={`Discard ${activeItem.change.kind} ${activeItem.change.name}`}
                        isDisabled={busy || discardingKey === activeItem.key}
                        onPress={() =>
                          void handleDiscardItem(activeItem.change)
                        }
                        data-testid="changeset-discard-item"
                        className="shrink-0 text-muted-foreground hover:text-destructive"
                      >
                        {discardingKey === activeItem.key ? (
                          <Spinner className="size-3" />
                        ) : (
                          <Trash className="size-3.5" weight="regular" />
                        )}
                        Discard
                      </Button>
                    )}
                  </div>

                  {dependencyWarningFor(activeItem) && (
                    <div className="flex items-center gap-1.5 text-xs text-severity-warning-text">
                      <Warning className="size-3.5 shrink-0" weight="regular" />
                      <span>{dependencyWarningFor(activeItem)}</span>
                    </div>
                  )}

                  <DiffList
                    rows={activeItem.rows}
                    itemKey={activeItem.key}
                    operation={activeItem.change.operation}
                  />
                </article>
              )}
            </div>
          </div>
        )}

        <ChangesetReviewBannerSlot
          project={project}
          env={env}
          changeset={changesetQuery.data}
        />

        {/* Quiet Footer */}
        <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-surface/55 px-5 py-3">
          {canWrite ? (
            <>
              <div className="flex items-center gap-1.5">
                {confirmDiscardAll ? (
                  <>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      isDisabled={busy || count === 0}
                      onPress={() => void handleDiscardAll()}
                    >
                      {discardAll.isPending && <Spinner className="size-3.5" />}
                      Discard all ({count})
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      isDisabled={busy}
                      onPress={() => setConfirmDiscardAll(false)}
                    >
                      Cancel
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    isDisabled={busy || count === 0}
                    onPress={() => setConfirmDiscardAll(true)}
                    className="text-muted-foreground hover:text-destructive"
                  >
                    Discard all
                  </Button>
                )}
              </div>

              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  isDisabled={busy || deployCount === 0 || hasDependencyIssue}
                  onPress={() => void handleDeploy()}
                  data-testid="changeset-review-deploy-button"
                >
                  {deployChangeset.isPending ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <RocketLaunch className="size-3.5" weight="regular" />
                  )}
                  {isPartialSelection
                    ? `Deploy ${includedCount} of ${count}`
                    : `Deploy ${count} ${count === 1 ? "change" : "changes"}`}
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">Read-only preview</p>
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
        </footer>
      </div>
    </Dialog>
  );
}
