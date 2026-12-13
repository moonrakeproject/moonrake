import {
  Button,
  Checkbox,
  Dialog,
  DialogClose,
  DialogTitle,
  EmptyState,
  ScrollArea,
  Skeleton,
  Spinner,
} from "@moonrake/ui";
import {
  ArrowLeft,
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
import { useEffect, useMemo, useRef, useState } from "react";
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
  create: "Created",
  update: "Updated",
  delete: "Deleted",
};

const INITIAL_ROWS_PER_ITEM = 8;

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
        { field: "backupSchedule", after: "0 2 * * *" },
        { field: "retentionDays", after: "30" },
        { field: "tlsMode", after: "require" },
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

// ─── Tri-state Checkbox Helper ──────────────────────────────────────

interface TriStateCheckboxArgs {
  checked: boolean;
  indeterminate?: boolean;
  onChange: () => void;
  ariaLabel: string;
}

function TriStateCheckbox({
  checked,
  indeterminate = false,
  onChange,
  ariaLabel,
}: TriStateCheckboxArgs) {
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  return (
    <Checkbox
      ref={ref}
      checked={checked}
      onChange={onChange}
      aria-label={ariaLabel}
    />
  );
}

// ─── Connected Diff Rows ────────────────────────────────────────────

interface DiffRowsTableArgs {
  rows: readonly DiffRow[];
  itemKey: string;
  operation: api.StagedChangeOp;
  expanded: boolean;
  onExpandRows: () => void;
}

function DiffRowsTable({
  rows,
  itemKey,
  operation,
  expanded,
  onExpandRows,
}: DiffRowsTableArgs) {
  if (rows.length === 0) {
    if (operation === "delete") {
      return (
        <div className="px-4 py-2.5 text-xs text-muted-foreground">
          Will be permanently removed on deploy.
        </div>
      );
    }
    return null;
  }

  const showAll = expanded || rows.length <= INITIAL_ROWS_PER_ITEM;
  const visibleRows = showAll ? rows : rows.slice(0, INITIAL_ROWS_PER_ITEM);
  const hiddenCount = rows.length - visibleRows.length;

  return (
    <div className="divide-y divide-border/45">
      {visibleRows.map((row) => {
        const kind = changesetReview.classifyDiffRow(row);
        const inline = changesetReview.isInlineScalarDiff(row);

        return (
          <div
            key={`${itemKey}-${row.field}`}
            className="grid grid-cols-1 sm:grid-cols-[minmax(130px,196px)_minmax(0,1fr)]"
          >
            <div className="flex items-center px-4 py-2 font-mono text-[11.5px] text-muted-foreground break-all sm:border-r sm:border-border/45">
              {row.field}
            </div>

            <div className="min-w-0 font-mono text-[11.5px] leading-relaxed">
              {row.masked ? (
                <div className="flex items-center gap-1.5 px-3.5 py-2 text-muted-foreground">
                  <LockSimple className="size-3 shrink-0" weight="regular" />
                  <span className="tracking-widest">••••••••</span>
                  <span className="font-sans text-[11px] text-muted-foreground/75">
                    {kind === "added"
                      ? "added"
                      : kind === "removed"
                        ? "removed"
                        : "rotated"}
                  </span>
                </div>
              ) : inline ? (
                <div className="flex flex-wrap items-center gap-1.5 px-3.5 py-2">
                  <span className="text-muted-foreground break-all">
                    {row.before}
                  </span>
                  <ArrowRight
                    className="size-3 shrink-0 text-muted-foreground/50"
                    weight="regular"
                    aria-hidden="true"
                  />
                  <span className="text-foreground break-all">{row.after}</span>
                </div>
              ) : kind === "added" ? (
                <div className="flex items-start gap-2 bg-severity-success/[0.06] px-3.5 py-2 text-foreground">
                  <span
                    className="w-3 shrink-0 select-none text-severity-success-text"
                    aria-hidden="true"
                  >
                    +
                  </span>
                  <span className="min-w-0 break-all">{row.after}</span>
                </div>
              ) : kind === "removed" ? (
                <div className="flex items-start gap-2 bg-severity-critical/[0.06] px-3.5 py-2 text-muted-foreground">
                  <span
                    className="w-3 shrink-0 select-none text-severity-critical-text"
                    aria-hidden="true"
                  >
                    −
                  </span>
                  <span className="min-w-0 break-all">{row.before}</span>
                </div>
              ) : (
                <div className="divide-y divide-border/30">
                  {row.before !== undefined && (
                    <div className="flex items-start gap-2 bg-severity-critical/[0.06] px-3.5 py-1.5 text-muted-foreground">
                      <span
                        className="w-3 shrink-0 select-none text-severity-critical-text"
                        aria-hidden="true"
                      >
                        −
                      </span>
                      <span className="min-w-0 break-all">{row.before}</span>
                    </div>
                  )}
                  {row.after !== undefined && (
                    <div className="flex items-start gap-2 bg-severity-success/[0.07] px-3.5 py-1.5 text-foreground">
                      <span
                        className="w-3 shrink-0 select-none text-severity-success-text"
                        aria-hidden="true"
                      >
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

      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={onExpandRows}
          className="flex w-full cursor-pointer items-center justify-center bg-surface/40 px-4 py-2 text-xs text-muted-foreground transition-colors hover:bg-surface/80 hover:text-foreground"
        >
          Show {hiddenCount} more {hiddenCount === 1 ? "field" : "fields"}
        </button>
      )}
    </div>
  );
}

// ─── GitHub-style Connected Resource Diff Block ─────────────────────

interface ResourceDiffBlockArgs {
  item: DisplayReviewItem;
  collapsed: boolean;
  rowsExpanded: boolean;
  excluded: boolean;
  isPulsing: boolean;
  isFocused: boolean;
  dependencyWarning?: string;
  canWrite: boolean;
  busy: boolean;
  isDiscarding: boolean;
  onToggleCollapse: () => void;
  onExpandRows: () => void;
  onFocus?: () => void;
  onDiscard: () => void;
  registerRef?: (el: HTMLElement | null) => void;
}

function ResourceDiffBlock({
  item,
  collapsed,
  rowsExpanded,
  excluded,
  isPulsing,
  isFocused,
  dependencyWarning,
  canWrite,
  busy,
  isDiscarding,
  onToggleCollapse,
  onExpandRows,
  onFocus,
  onDiscard,
  registerRef,
}: ResourceDiffBlockArgs) {
  const { change, rows } = item;
  const hasBody = rows.length > 0 || change.operation === "delete";
  const showSlug = hasDistinctDisplayName(item);

  return (
    <article
      ref={registerRef}
      data-testid="changeset-item"
      data-kind={change.kind}
      data-name={change.name}
      data-operation={change.operation}
      className={cn(
        "group/block scroll-mt-4 rounded-lg border bg-card transition-all",
        isPulsing
          ? "border-foreground/35 ring-2 ring-foreground/10"
          : "border-border",
        excluded && "opacity-45",
      )}
    >
      {/* Sticky file-like header */}
      <div
        className={cn(
          "sticky top-0 z-10 flex items-center justify-between gap-2 rounded-t-lg bg-surface/90 px-3.5 py-2 backdrop-blur-sm",
          !collapsed && hasBody
            ? "border-b border-border/75"
            : "rounded-b-lg",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {hasBody && !isFocused && (
            <button
              type="button"
              onClick={onToggleCollapse}
              aria-expanded={!collapsed}
              aria-label={collapsed ? "Expand diff" : "Collapse diff"}
              className="cursor-pointer rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              {collapsed ? (
                <CaretRight className="size-3.5" weight="regular" />
              ) : (
                <CaretDown className="size-3.5" weight="regular" />
              )}
            </button>
          )}
          <span
            className={cn(
              "w-3 shrink-0 font-mono text-xs font-semibold",
              OP_GLYPH_CLASSES[change.operation],
            )}
            aria-hidden="true"
          >
            {OP_GLYPHS[change.operation]}
          </span>
          {onFocus && !isFocused ? (
            <button
              type="button"
              onClick={onFocus}
              className="truncate text-left text-[13px] font-medium text-foreground transition-colors hover:underline"
            >
              {item.displayName ?? change.name}
            </button>
          ) : (
            <span className="truncate text-[13px] font-medium text-foreground">
              {item.displayName ?? change.name}
            </span>
          )}
          {showSlug && (
            <span className="hidden truncate font-mono text-[11px] text-muted-foreground sm:inline">
              {change.name}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="text-[11px] text-muted-foreground/80">
            {excluded ? "Excluded" : OP_WORDS[change.operation]}
          </span>
          {canWrite && (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={`Discard ${change.kind} ${change.name}`}
              isDisabled={busy || isDiscarding}
              onPress={onDiscard}
              data-testid="changeset-discard-item"
              className={cn(
                "text-muted-foreground/70 hover:text-destructive",
                !isFocused &&
                  "opacity-0 transition-opacity group-hover/block:opacity-100 focus-visible:opacity-100",
              )}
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

      {dependencyWarning && (
        <div className="flex items-center gap-1.5 border-b border-severity-warning/25 bg-severity-warning/10 px-4 py-1.5 text-xs text-severity-warning-text">
          <Warning className="size-3.5 shrink-0" weight="regular" />
          <span>{dependencyWarning}</span>
        </div>
      )}

      {(!collapsed || isFocused) && hasBody && (
        <div className="overflow-hidden rounded-b-lg">
          <DiffRowsTable
            rows={rows}
            itemKey={item.key}
            operation={change.operation}
            expanded={rowsExpanded || isFocused}
            onExpandRows={onExpandRows}
          />
        </div>
      )}
    </article>
  );
}

// ─── Loading State ──────────────────────────────────────────────────

function ReviewLoadingState() {
  return (
    <div className="space-y-3 p-5">
      {[0, 1, 2].map((idx) => (
        <div key={idx} className="rounded-lg border border-border p-3.5">
          <div className="flex items-center justify-between">
            <Skeleton className="h-4 w-40 rounded" />
            <Skeleton className="h-3.5 w-16 rounded" />
          </div>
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

  // Temporary mock toggle so the user can test with 12 diverse changes.
  const [useSampleData, setUseSampleData] = useState(true);
  const [sampleItems, setSampleItems] = useState<DisplayReviewItem[]>(() =>
    buildSampleReviewItems(env),
  );

  // Focused filter (optional drill-in when clicking a resource/group title).
  const [focusedGroupKind, setFocusedGroupKind] =
    useState<api.StagedChangeKind | null>(null);
  const [focusedItemKey, setFocusedItemKey] = useState<string | null>(null);

  // Connected tree + scroll state
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [pulsingKey, setPulsingKey] = useState<string | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<
    Set<api.StagedChangeKind>
  >(() => new Set());
  const [collapsedCards, setCollapsedCards] = useState<Set<string>>(
    () => new Set(),
  );
  const [expandedRowKeys, setExpandedRowKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [excludedKeys, setExcludedKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [discardingKey, setDiscardingKey] = useState<string | null>(null);
  const [confirmDiscardAll, setConfirmDiscardAll] = useState(false);

  const streamRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const groupRefs = useRef<Map<api.StagedChangeKind, HTMLElement>>(new Map());

  // Reset transient state when the dialog closes/reopens.
  useEffect(() => {
    if (!open) {
      setFocusedGroupKind(null);
      setFocusedItemKey(null);
      setActiveKey(null);
      setPulsingKey(null);
      setCollapsedGroups(new Set());
      setCollapsedCards(new Set());
      setExpandedRowKeys(new Set());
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

  useEffect(() => {
    if (!pulsingKey) return;
    const timer = window.setTimeout(() => setPulsingKey(null), 1100);
    return () => window.clearTimeout(timer);
  }, [pulsingKey]);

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

  const grouped = useMemo(() => {
    const groups: { kind: api.StagedChangeKind; items: DisplayReviewItem[] }[] =
      [];
    for (const kind of KIND_ORDER) {
      const items = allItems.filter((item) => item.change.kind === kind);
      if (items.length > 0) groups.push({ kind, items });
    }
    return groups;
  }, [allItems]);

  // Keep drill-in focus valid if an item/group disappears.
  const validFocusedItem = useMemo(
    () =>
      focusedItemKey
        ? allItems.find((i) => i.key === focusedItemKey)
        : undefined,
    [allItems, focusedItemKey],
  );
  const validFocusedGroup = useMemo(
    () =>
      !validFocusedItem && focusedGroupKind
        ? grouped.find((g) => g.kind === focusedGroupKind)
        : undefined,
    [grouped, focusedGroupKind, validFocusedItem],
  );

  // Scroll-sync left tree active item with right ScrollArea.
  useEffect(() => {
    if (!open || validFocusedItem || count <= 1) return;
    const root = streamRef.current;
    if (!root) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        const topKey = visible[0]?.target.getAttribute("data-review-key");
        if (topKey) setActiveKey(topKey);
      },
      { root, rootMargin: "0px 0px -65% 0px", threshold: 0.05 },
    );

    for (const [key, el] of cardRefs.current) {
      el.setAttribute("data-review-key", key);
      observer.observe(el);
    }
    return () => observer.disconnect();
  }, [open, count, validFocusedItem]);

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
  const heldBackCount = count - includedCount;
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

  const toggleGroupInclude = (items: readonly DisplayReviewItem[]) => {
    const allIncluded = items.every((item) => !excludedKeys.has(item.key));
    setExcludedKeys((prev) => {
      const next = new Set(prev);
      for (const item of items) {
        if (allIncluded) next.add(item.key);
        else next.delete(item.key);
      }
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

  const toggleGroupFolder = (kind: api.StagedChangeKind) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  };

  const toggleCardCollapse = (key: string) => {
    setCollapsedCards((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const expandItemRows = (key: string) => {
    setExpandedRowKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  const jumpToGroup = (kind: api.StagedChangeKind) => {
    setFocusedItemKey(null);
    setFocusedGroupKind(null);
    setCollapsedGroups((prev) => {
      if (!prev.has(kind)) return prev;
      const next = new Set(prev);
      next.delete(kind);
      return next;
    });
    requestAnimationFrame(() => {
      const el = groupRefs.current.get(kind);
      el?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  };

  const jumpToItem = (item: DisplayReviewItem) => {
    setFocusedItemKey(null);
    if (focusedGroupKind && focusedGroupKind !== item.change.kind) {
      setFocusedGroupKind(null);
    }
    setActiveKey(item.key);
    setPulsingKey(item.key);
    setCollapsedCards((prev) => {
      if (!prev.has(item.key)) return prev;
      const next = new Set(prev);
      next.delete(item.key);
      return next;
    });
    requestAnimationFrame(() => {
      const el = cardRefs.current.get(item.key);
      el?.scrollIntoView({ behavior: "smooth", block: "start" });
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
  const showTree = count > 1;
  const visibleGroups = validFocusedGroup ? [validFocusedGroup] : grouped;
  const highlightedKey = validFocusedItem?.key ?? activeKey ?? allItems[0]?.key;

  return (
    <Dialog
      isOpen={open}
      onOpenChange={onOpenChange}
      showCloseButton={false}
      className={cn(
        "gap-0 overflow-hidden p-0",
        count === 0
          ? "sm:max-w-md"
          : showTree
            ? "sm:max-w-5xl"
            : "sm:max-w-2xl",
      )}
    >
      <div
        data-testid="changeset-review-dialog"
        className={cn(
          "flex min-h-0 flex-col",
          showTree ? "h-[min(84vh,720px)]" : "max-h-[min(82vh,680px)]",
        )}
      >
        {/* Minimal Header */}
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <DialogTitle className="pr-0">Review changes</DialogTitle>
            <span className="font-mono text-xs text-muted-foreground">
              {env}
            </span>
            <button
              type="button"
              onClick={() => {
                setUseSampleData((prev) => !prev);
                setExcludedKeys(new Set());
                setFocusedGroupKind(null);
                setFocusedItemKey(null);
                if (!useSampleData) {
                  setSampleItems(buildSampleReviewItems(env));
                }
              }}
              className={cn(
                "cursor-pointer rounded border px-1.5 py-0.5 font-mono text-[10.5px] transition-colors",
                useSampleData
                  ? "border-severity-info/40 bg-severity-info/12 text-severity-info-text"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              {useSampleData ? "Mock 12" : "Live"}
            </button>
          </div>

          <DialogClose
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="size-4" weight="regular" />
            <span className="sr-only">Close</span>
          </DialogClose>
        </header>

        {/* Body */}
        {isInitialLoading ? (
          <ReviewLoadingState />
        ) : count === 0 ? (
          <div className="p-6 text-center">
            <EmptyState
              compact
              title="No staged changes"
              description="Everything in this environment is up to date."
            />
            {useSampleData && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="mt-3"
                onPress={() => setSampleItems(buildSampleReviewItems(env))}
              >
                Reset 12 mock changes
              </Button>
            )}
          </div>
        ) : (
          <div
            className={cn(
              "grid min-h-0 flex-1",
              showTree
                ? "grid-cols-1 md:grid-cols-[248px_minmax(0,1fr)]"
                : "grid-cols-1",
            )}
          >
            {/* Left Connected Tree Panel */}
            {showTree && (
              <ScrollArea
                aria-label="Changed resources tree"
                className="hidden min-h-0 border-r border-border bg-surface/30 p-3 md:block"
              >
                {/* Root all-changes header */}
                <div className="mb-2.5 flex items-center justify-between gap-2 px-1.5 py-1">
                  <div className="flex min-w-0 items-center gap-2">
                    {canSelect && (
                      <TriStateCheckbox
                        checked={includedCount === count}
                        indeterminate={
                          includedCount > 0 && includedCount < count
                        }
                        onChange={toggleAllInclude}
                        ariaLabel="Include all staged changes"
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setFocusedItemKey(null);
                        setFocusedGroupKind(null);
                        streamRef.current?.scrollTo({
                          top: 0,
                          behavior: "smooth",
                        });
                      }}
                      className="cursor-pointer text-xs font-medium text-foreground transition-colors hover:text-foreground/80"
                    >
                      All changes
                    </button>
                  </div>
                  <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                    {isPartialSelection ? `${includedCount}/${count}` : count}
                  </span>
                </div>

                {/* Collapsible grouped tree */}
                <div className="space-y-1.5">
                  {grouped.map((group) => {
                    const isFolderCollapsed = collapsedGroups.has(group.kind);
                    const groupIncludedCount = group.items.filter(
                      (i) => !excludedKeys.has(i.key),
                    ).length;
                    const groupAllIncluded =
                      groupIncludedCount === group.items.length;
                    const groupIndeterminate =
                      groupIncludedCount > 0 &&
                      groupIncludedCount < group.items.length;

                    return (
                      <div key={group.kind}>
                        <div className="flex items-center gap-1 rounded-md px-1 py-1 text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground">
                          <button
                            type="button"
                            onClick={() => toggleGroupFolder(group.kind)}
                            aria-expanded={!isFolderCollapsed}
                            aria-label={
                              isFolderCollapsed
                                ? `Expand ${KIND_LABELS[group.kind]}`
                                : `Collapse ${KIND_LABELS[group.kind]}`
                            }
                            className="cursor-pointer rounded p-0.5 text-muted-foreground/75 hover:text-foreground"
                          >
                            {isFolderCollapsed ? (
                              <CaretRight className="size-3" weight="regular" />
                            ) : (
                              <CaretDown className="size-3" weight="regular" />
                            )}
                          </button>

                          {canSelect && (
                            <TriStateCheckbox
                              checked={groupAllIncluded}
                              indeterminate={groupIndeterminate}
                              onChange={() => toggleGroupInclude(group.items)}
                              ariaLabel={`Include all ${KIND_LABELS[group.kind]}`}
                            />
                          )}

                          <button
                            type="button"
                            onClick={() => jumpToGroup(group.kind)}
                            className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 pl-0.5 text-left text-xs font-medium"
                          >
                            <span className="truncate">
                              {KIND_LABELS[group.kind]}
                            </span>
                            <span className="font-mono text-[10.5px] opacity-70 tabular-nums">
                              {group.items.length}
                            </span>
                          </button>
                        </div>

                        {!isFolderCollapsed && (
                          <div className="mt-0.5 ml-[11px] space-y-0.5 border-l border-border/65 pl-2.5">
                            {group.items.map((item) => {
                              const isActive = highlightedKey === item.key;
                              const included = !excludedKeys.has(item.key);
                              return (
                                <div
                                  key={item.key}
                                  className={cn(
                                    "relative flex items-center gap-2 rounded-md px-2 py-1 transition-colors",
                                    isActive
                                      ? "bg-card text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.05)] ring-1 ring-border/75"
                                      : "text-muted-foreground hover:bg-muted/40 hover:text-foreground",
                                    canSelect && !included && "opacity-45",
                                  )}
                                >
                                  {canSelect && (
                                    <Checkbox
                                      checked={included}
                                      onChange={() =>
                                        toggleItemInclude(item.key)
                                      }
                                      aria-label={`Include ${item.change.kind} ${item.change.name} in deploy`}
                                    />
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => jumpToItem(item)}
                                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                                  >
                                    <span
                                      className={cn(
                                        "w-2.5 shrink-0 font-mono text-xs font-semibold",
                                        OP_GLYPH_CLASSES[item.change.operation],
                                      )}
                                      aria-hidden="true"
                                    >
                                      {OP_GLYPHS[item.change.operation]}
                                    </span>
                                    <span className="min-w-0 flex-1 truncate text-xs">
                                      {item.displayName ?? item.change.name}
                                    </span>
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </ScrollArea>
            )}

            {/* Right Connected Diff Stream */}
            <ScrollArea ref={streamRef} className="min-h-0 px-5 py-4">
              {validFocusedItem ? (
                <div className="space-y-3">
                  <button
                    type="button"
                    onClick={() => setFocusedItemKey(null)}
                    className="inline-flex cursor-pointer items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <ArrowLeft className="size-3" weight="regular" />
                    Back to all changes
                  </button>

                  <ResourceDiffBlock
                    item={validFocusedItem}
                    collapsed={false}
                    rowsExpanded={true}
                    excluded={canSelect && excludedKeys.has(validFocusedItem.key)}
                    isPulsing={false}
                    isFocused={true}
                    dependencyWarning={dependencyWarningFor(validFocusedItem)}
                    canWrite={canWrite}
                    busy={busy}
                    isDiscarding={discardingKey === validFocusedItem.key}
                    onToggleCollapse={() => {}}
                    onExpandRows={() => expandItemRows(validFocusedItem.key)}
                    onDiscard={() =>
                      void handleDiscardItem(validFocusedItem.change)
                    }
                  />
                </div>
              ) : (
                <div className="space-y-6">
                  {validFocusedGroup && (
                    <div className="flex items-center justify-between">
                      <button
                        type="button"
                        onClick={() => setFocusedGroupKind(null)}
                        className="inline-flex cursor-pointer items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                      >
                        <ArrowLeft className="size-3" weight="regular" />
                        Back to all changes
                      </button>
                    </div>
                  )}

                  {visibleGroups.map((group) => (
                    <section
                      key={group.kind}
                      ref={(el) => {
                        if (el) groupRefs.current.set(group.kind, el);
                        else groupRefs.current.delete(group.kind);
                      }}
                      className="scroll-mt-4 space-y-2.5"
                    >
                      {grouped.length > 1 && (
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setFocusedGroupKind((prev) =>
                                prev === group.kind ? null : group.kind,
                              )
                            }
                            className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                          >
                            <span>{KIND_LABELS[group.kind]}</span>
                            <span className="font-mono text-[11px] opacity-70 tabular-nums">
                              {group.items.length}
                            </span>
                          </button>
                        </div>
                      )}

                      <div className="space-y-3">
                        {group.items.map((item) => (
                          <ResourceDiffBlock
                            key={item.key}
                            item={item}
                            collapsed={collapsedCards.has(item.key)}
                            rowsExpanded={expandedRowKeys.has(item.key)}
                            excluded={canSelect && excludedKeys.has(item.key)}
                            isPulsing={pulsingKey === item.key}
                            isFocused={false}
                            dependencyWarning={dependencyWarningFor(item)}
                            canWrite={canWrite}
                            busy={busy}
                            isDiscarding={discardingKey === item.key}
                            onToggleCollapse={() =>
                              toggleCardCollapse(item.key)
                            }
                            onExpandRows={() => expandItemRows(item.key)}
                            onFocus={
                              showTree
                                ? () => setFocusedItemKey(item.key)
                                : undefined
                            }
                            onDiscard={() =>
                              void handleDiscardItem(item.change)
                            }
                            registerRef={(el) => {
                              if (el) cardRefs.current.set(item.key, el);
                              else cardRefs.current.delete(item.key);
                            }}
                          />
                        ))}
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </ScrollArea>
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

              <div className="flex items-center gap-3">
                {isPartialSelection && heldBackCount > 0 && (
                  <span className="text-xs text-muted-foreground">
                    {heldBackCount} remain staged
                  </span>
                )}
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
