import {
  ActionButton,
  Button,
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
  SectionCardContent,
  SectionCardFooter,
  Skeleton,
  Spinner,
  StatusBadge,
  type StatusTone,
} from "@moonrake/ui";
import {
  ArrowLeft,
  Check,
  Eye,
  EyeSlash,
  LockKey,
  PencilSimple,
  Plus,
  Trash,
  X,
} from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { useGlobalCan } from "@/lib/auth";
import { cn } from "@/lib/utils";
import { variablesEnv } from "@/pages/projects/variables/env-format";

type AccessMode = "projects" | "labels" | "all";

interface LabelPair {
  id: string;
  key: string;
  value: string;
}

function storePhaseTone(phase?: api.SecretStorePhase): StatusTone {
  switch (phase) {
    case "Ready":
      return "success";
    case "Degraded":
      return "critical";
    case "Pending":
      return "info";
    default:
      return "neutral";
  }
}

function describeAccess(access?: api.SecretStoreAccess): string {
  if (!access) return "No projects";
  const parts: string[] = [];
  if (access.allProjects) {
    parts.push("All projects");
  } else {
    const projs = access.projects ?? [];
    const projLabels = Object.entries(access.projectSelector ?? {});
    if (projs.length > 0) {
      parts.push(
        projs.length <= 2 ? projs.join(", ") : `${projs.length} projects`,
      );
    }
    if (projLabels.length > 0) {
      parts.push(projLabels.map(([k, v]) => `${k}=${v}`).join(", "));
    }
  }
  if (parts.length === 0) return "No projects";
  const envLabels = Object.entries(access.environmentSelector ?? {});
  if (envLabels.length > 0) {
    parts.push(`env: ${envLabels.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  }
  return parts.join(" · ");
}

function recordToPairs(
  rec: Record<string, string> | undefined,
  prefix: string,
): LabelPair[] {
  if (!rec) return [];
  return Object.entries(rec)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value], idx) => ({
      id: `${prefix}-${idx}-${key}`,
      key,
      value,
    }));
}

function pairsToRecord(pairs: readonly LabelPair[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs) {
    const k = p.key.trim();
    if (!k) continue;
    out[k] = p.value.trim();
  }
  return out;
}

function detectAccessMode(access?: api.SecretStoreAccess): AccessMode {
  if (access?.allProjects) return "all";
  if (
    access?.projectSelector &&
    Object.keys(access.projectSelector).length > 0 &&
    (!access.projects || access.projects.length === 0)
  ) {
    return "labels";
  }
  return "projects";
}

function slugifyStoreName(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
}

function normalizeAccessForCompare(access?: api.SecretStoreAccess): string {
  const sortedRecord = (r?: Record<string, string>) =>
    Object.entries(r ?? {})
      .filter(([k]) => k.trim().length > 0)
      .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify({
    allProjects: Boolean(access?.allProjects),
    projects: [...(access?.projects ?? [])].sort(),
    projectSelector: sortedRecord(access?.projectSelector),
    environmentSelector: sortedRecord(access?.environmentSelector),
  });
}

// ─── Access Policy Editor with Live Preview ─────────────────────────

interface AccessPolicyEditorArgs {
  value: api.SecretStoreAccess;
  onChange: (next: api.SecretStoreAccess) => void;
  projects: readonly api.Project[];
  disabled?: boolean;
}

function AccessPolicyEditor({
  value,
  onChange,
  projects,
  disabled = false,
}: AccessPolicyEditorArgs) {
  const [mode, setMode] = useState<AccessMode>(() => detectAccessMode(value));
  const nextIdRef = useRef(1);
  const [projLabelPairs, setProjLabelPairs] = useState<LabelPair[]>(() =>
    recordToPairs(value.projectSelector, "pl"),
  );
  const [envLabelPairs, setEnvLabelPairs] = useState<LabelPair[]>(() =>
    recordToPairs(value.environmentSelector, "el"),
  );
  const [showEnvFilter, setShowEnvFilter] = useState(
    () => Object.keys(value.environmentSelector ?? {}).length > 0,
  );

  const previewMutation = useMutation(api.secretStores.preview);
  const [previewData, setPreviewData] =
    useState<api.SecretStorePreviewResponse | null>(null);

  const serializedAccess = normalizeAccessForCompare(value);
  const previewMutateRef = useRef(previewMutation.mutate);
  previewMutateRef.current = previewMutation.mutate;
  const latestAccessRef = useRef(value);
  latestAccessRef.current = value;

  useEffect(() => {
    void serializedAccess;
    const timer = window.setTimeout(() => {
      previewMutateRef.current(latestAccessRef.current, {
        onSuccess: (res) => setPreviewData(res),
        onError: () => setPreviewData(null),
      });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [serializedAccess]);

  const selectedProjects = useMemo(
    () => new Set(value.projects ?? []),
    [value.projects],
  );

  const switchMode = (nextMode: AccessMode) => {
    setMode(nextMode);
    const envSelector = pairsToRecord(envLabelPairs);
    const envPart =
      Object.keys(envSelector).length > 0
        ? { environmentSelector: envSelector }
        : {};
    if (nextMode === "all") {
      onChange({ allProjects: true, ...envPart });
    } else if (nextMode === "labels") {
      const nextPairs =
        projLabelPairs.length > 0
          ? projLabelPairs
          : [{ id: `pl-init-${nextIdRef.current++}`, key: "", value: "" }];
      setProjLabelPairs(nextPairs);
      const sel = pairsToRecord(nextPairs);
      onChange({
        ...(Object.keys(sel).length > 0 ? { projectSelector: sel } : {}),
        ...envPart,
      });
    } else {
      onChange({
        projects: value.projects ?? [],
        ...envPart,
      });
    }
  };

  const toggleProject = (projName: string) => {
    const next = new Set(selectedProjects);
    if (next.has(projName)) next.delete(projName);
    else next.add(projName);
    const envSelector = pairsToRecord(envLabelPairs);
    onChange({
      projects: Array.from(next).sort(),
      ...(Object.keys(envSelector).length > 0
        ? { environmentSelector: envSelector }
        : {}),
    });
  };

  const updateProjLabelPairs = (nextPairs: LabelPair[]) => {
    setProjLabelPairs(nextPairs);
    const sel = pairsToRecord(nextPairs);
    const envSelector = pairsToRecord(envLabelPairs);
    onChange({
      ...(Object.keys(sel).length > 0 ? { projectSelector: sel } : {}),
      ...(Object.keys(envSelector).length > 0
        ? { environmentSelector: envSelector }
        : {}),
    });
  };

  const updateEnvLabelPairs = (nextPairs: LabelPair[]) => {
    setEnvLabelPairs(nextPairs);
    const envSelector = pairsToRecord(nextPairs);
    const base: api.SecretStoreAccess =
      mode === "all"
        ? { allProjects: true }
        : mode === "labels"
          ? (() => {
              const sel = pairsToRecord(projLabelPairs);
              return Object.keys(sel).length > 0
                ? { projectSelector: sel }
                : {};
            })()
          : { projects: value.projects ?? [] };
    onChange({
      ...base,
      ...(Object.keys(envSelector).length > 0
        ? { environmentSelector: envSelector }
        : {}),
    });
  };

  return (
    <div className="space-y-4">
      <div className="inline-flex items-center gap-1 rounded-md border border-border bg-surface/50 p-0.5">
        {(
          [
            { id: "projects", label: "Specific projects" },
            { id: "labels", label: "By labels" },
            { id: "all", label: "All projects" },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            disabled={disabled}
            data-testid={`secret-store-access-mode-${tab.id}`}
            onClick={() => switchMode(tab.id)}
            className={cn(
              "h-7 cursor-pointer rounded-[4px] px-2.5 text-xs font-medium transition-colors",
              mode === tab.id
                ? "bg-card text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {mode === "projects" && (
        <div className="space-y-1.5">
          {projects.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No projects exist yet. You can grant access once projects are
              created.
            </p>
          ) : (
            <div className="max-h-44 divide-y divide-border overflow-y-auto rounded-md border border-border">
              {projects.map((p) => {
                const checked = selectedProjects.has(p.name);
                return (
                  <label
                    key={p.name}
                    className="flex cursor-pointer items-center justify-between gap-2 px-2.5 py-2 text-xs hover:bg-muted/30"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={() => toggleProject(p.name)}
                        className="size-3.5 rounded border-border accent-foreground"
                      />
                      <span className="truncate font-medium text-foreground">
                        {p.spec.displayName || p.name}
                      </span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {p.name}
                      </span>
                    </span>
                    {p.labels && Object.keys(p.labels).length > 0 && (
                      <span className="truncate font-mono text-[10.5px] text-muted-foreground">
                        {Object.entries(p.labels)
                          .map(([k, v]) => `${k}=${v}`)
                          .join(" ")}
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
          )}
        </div>
      )}

      {mode === "labels" && (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            Projects matching all labels below can access keys from this store.
          </p>
          <div className="space-y-1.5">
            {projLabelPairs.map((pair) => (
              <div key={pair.id} className="flex items-center gap-2">
                <Input
                  inputSize="sm"
                  value={pair.key}
                  disabled={disabled}
                  placeholder="team"
                  aria-label="Project label key"
                  className="font-mono"
                  onChange={(e) =>
                    updateProjLabelPairs(
                      projLabelPairs.map((item) =>
                        item.id === pair.id
                          ? { ...item, key: e.target.value }
                          : item,
                      ),
                    )
                  }
                />
                <span className="font-mono text-xs text-muted-foreground">
                  =
                </span>
                <Input
                  inputSize="sm"
                  value={pair.value}
                  disabled={disabled}
                  placeholder="payments"
                  aria-label="Project label value"
                  className="font-mono"
                  onChange={(e) =>
                    updateProjLabelPairs(
                      projLabelPairs.map((item) =>
                        item.id === pair.id
                          ? { ...item, value: e.target.value }
                          : item,
                      ),
                    )
                  }
                />
                <button
                  type="button"
                  disabled={disabled}
                  aria-label="Remove project label"
                  onClick={() =>
                    updateProjLabelPairs(
                      projLabelPairs.filter((item) => item.id !== pair.id),
                    )
                  }
                  className="cursor-pointer rounded p-1 text-muted-foreground hover:text-destructive"
                >
                  <X className="size-3.5" weight="regular" />
                </button>
              </div>
            ))}
          </div>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            isDisabled={disabled}
            onPress={() =>
              updateProjLabelPairs([
                ...projLabelPairs,
                { id: `pl-${nextIdRef.current++}`, key: "", value: "" },
              ])
            }
          >
            <Plus className="size-3" weight="regular" />
            Add label
          </Button>
        </div>
      )}

      {mode === "all" && (
        <p className="text-xs text-muted-foreground">
          Every project in this cluster can reference keys from this store.
        </p>
      )}

      {/* Optional Environment label filter */}
      <div className="space-y-2 border-t border-border/70 pt-3">
        {!showEnvFilter ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setShowEnvFilter(true);
              if (envLabelPairs.length === 0) {
                setEnvLabelPairs([
                  { id: `el-${nextIdRef.current++}`, key: "", value: "" },
                ]);
              }
            }}
            className="cursor-pointer text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            Restrict by environment labels
          </button>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">
                Environment labels (optional)
              </span>
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  setShowEnvFilter(false);
                  updateEnvLabelPairs([]);
                }}
                className="cursor-pointer text-xs text-muted-foreground hover:text-foreground"
              >
                Clear
              </button>
            </div>
            {envLabelPairs.map((pair) => (
              <div key={pair.id} className="flex items-center gap-2">
                <Input
                  inputSize="sm"
                  value={pair.key}
                  disabled={disabled}
                  placeholder="tier"
                  aria-label="Environment label key"
                  className="font-mono"
                  onChange={(e) =>
                    updateEnvLabelPairs(
                      envLabelPairs.map((item) =>
                        item.id === pair.id
                          ? { ...item, key: e.target.value }
                          : item,
                      ),
                    )
                  }
                />
                <span className="font-mono text-xs text-muted-foreground">
                  =
                </span>
                <Input
                  inputSize="sm"
                  value={pair.value}
                  disabled={disabled}
                  placeholder="production"
                  aria-label="Environment label value"
                  className="font-mono"
                  onChange={(e) =>
                    updateEnvLabelPairs(
                      envLabelPairs.map((item) =>
                        item.id === pair.id
                          ? { ...item, value: e.target.value }
                          : item,
                      ),
                    )
                  }
                />
                <button
                  type="button"
                  disabled={disabled}
                  aria-label="Remove environment label"
                  onClick={() =>
                    updateEnvLabelPairs(
                      envLabelPairs.filter((item) => item.id !== pair.id),
                    )
                  }
                  className="cursor-pointer rounded p-1 text-muted-foreground hover:text-destructive"
                >
                  <X className="size-3.5" weight="regular" />
                </button>
              </div>
            ))}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              isDisabled={disabled}
              onPress={() =>
                updateEnvLabelPairs([
                  ...envLabelPairs,
                  { id: `el-${nextIdRef.current++}`, key: "", value: "" },
                ])
              }
            >
              <Plus className="size-3" weight="regular" />
              Add environment label
            </Button>
          </div>
        )}
      </div>

      {/* Live matched-projects preview */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-surface/40 px-3 py-2 text-xs"
        data-testid="secret-store-access-preview"
      >
        <span className="text-muted-foreground">
          {previewMutation.isPending && !previewData ? (
            "Checking matched projects..."
          ) : previewData ? (
            <>
              Matches{" "}
              <span className="font-medium text-foreground tabular-nums">
                {previewData.totalProjects}{" "}
                {previewData.totalProjects === 1 ? "project" : "projects"}
              </span>{" "}
              (
              <span className="tabular-nums">
                {previewData.totalEnvironments}{" "}
                {previewData.totalEnvironments === 1
                  ? "environment"
                  : "environments"}
              </span>
              )
            </>
          ) : (
            "No projects matched"
          )}
        </span>
        {previewData && previewData.matchedProjects.length > 0 && (
          <span className="truncate font-mono text-[11px] text-muted-foreground">
            {previewData.matchedProjects
              .slice(0, 4)
              .map((p) => p.name)
              .join(", ")}
            {previewData.matchedProjects.length > 4
              ? ` +${previewData.matchedProjects.length - 4}`
              : ""}
          </span>
        )}
      </div>
    </div>
  );
}

// ─── Store Keys Editor (Write-Only, Browser-Sealed) ─────────────────

interface StoreKeysSectionArgs {
  store: api.SecretStore;
  canManage: boolean;
}

function StoreKeysSection({ store, canManage }: StoreKeysSectionArgs) {
  const keysQuery = useQuery(api.secretStores.listKeys(store.name));
  const upsertKeys = useMutation(api.secretStores.upsertKeys);
  const removeKey = useMutation(api.secretStores.removeKey);

  const isWritable =
    store.spec.writable !== undefined
      ? store.spec.writable
      : store.spec.provider === "kubernetes";
  const canEdit = canManage && isWritable;
  const busy = upsertKeys.isPending || removeKey.isPending;

  const [newKey, setNewKey] = useState("");
  const [newVal, setNewVal] = useState("");
  const [showNewVal, setShowNewVal] = useState(false);
  const [recentKeys, setRecentKeys] = useState<string[]>([]);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingVal, setEditingVal] = useState("");
  const [showEditVal, setShowEditVal] = useState(false);
  const [batchDrafts, setBatchDrafts] = useState<
    { id: string; key: string; value: string }[] | null
  >(null);
  const batchIdRef = useRef(1);
  const keyInputRef = useRef<HTMLInputElement>(null);

  const keys = useMemo(() => {
    const raw = keysQuery.data ?? [];
    return variablesEnv.orderWithRecent({
      items: raw,
      recentKeys,
      getKey: (item) => item.key,
    });
  }, [keysQuery.data, recentKeys]);

  const handleAddSingle = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const k = newKey.trim();
    if (!k || !newVal || busy) return;
    try {
      await upsertKeys.mutateAsync({
        store: store.name,
        values: { [k]: newVal },
      });
      setRecentKeys((prev) => [...prev.filter((x) => x !== k), k]);
      setNewKey("");
      setNewVal("");
      setShowNewVal(false);
      keyInputRef.current?.focus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save secret");
    }
  };

  const handleKeyPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    if (!text.includes("\n") && !text.includes("=")) return;
    const parsed = variablesEnv.parseDotEnv(text);
    if (parsed.length === 0) return;
    e.preventDefault();
    if (parsed.length === 1 && !text.includes("\n")) {
      const first = parsed[0];
      if (first) {
        setNewKey(first.name);
        setNewVal(first.value ?? "");
      }
      return;
    }
    setBatchDrafts(
      parsed.map((item) => ({
        id: `sb-${batchIdRef.current++}`,
        key: item.name,
        value: item.value ?? "",
      })),
    );
  };

  const handleSaveBatch = async () => {
    if (!batchDrafts || busy) return;
    const values: Record<string, string> = {};
    const added: string[] = [];
    for (const d of batchDrafts) {
      const k = d.key.trim();
      if (!k || !d.value) continue;
      values[k] = d.value;
      added.push(k);
    }
    if (added.length === 0) return;
    try {
      await upsertKeys.mutateAsync({ store: store.name, values });
      setRecentKeys((prev) => [
        ...prev.filter((x) => !added.includes(x)),
        ...added,
      ]);
      setBatchDrafts(null);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to save secrets",
      );
    }
  };

  const handleRotateSave = async (key: string) => {
    if (!editingVal || busy) return;
    try {
      await upsertKeys.mutateAsync({
        store: store.name,
        values: { [key]: editingVal },
      });
      setEditingKey(null);
      setEditingVal("");
      setShowEditVal(false);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to rotate secret",
      );
    }
  };

  const handleDelete = async (key: string) => {
    if (busy) return;
    await removeKey.mutateAsync({ store: store.name, key });
  };

  return (
    <PageSection
      title="Keys"
      description={
        isWritable
          ? "Write-only secrets encrypted in the browser before upload."
          : "Read-only external secret store; rotate values directly in the external backend."
      }
    >
      {keysQuery.isLoading ? (
        <div className="space-y-2 border-t border-border pt-3">
          {["k1", "k2"].map((k) => (
            <Skeleton key={k} className="h-9 w-full rounded-md" />
          ))}
        </div>
      ) : keysQuery.isError ? (
        <ErrorState
          compact
          title="Unable to load keys"
          error={keysQuery.error}
          onRetry={() => void keysQuery.refetch()}
        />
      ) : keys.length === 0 && !canEdit ? (
        <div className="border-t border-border">
          <EmptyState
            icon={<LockKey weight="regular" />}
            title="No keys"
            description="No secret keys have been added to this store yet."
          />
        </div>
      ) : (
        <div>
          <div className="hidden grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_96px] items-center gap-4 px-2 pb-2 text-xs text-muted-foreground md:grid">
            <span>Key</span>
            <span>Value</span>
            <span className="sr-only">Actions</span>
          </div>
          <div className="divide-y divide-border border-y border-border">
            {keys.map((item) => {
              const isEditing = editingKey === item.key;
              return (
                <div
                  key={item.key}
                  data-testid="secret-store-key-row"
                  data-secret-key={item.key}
                  className="grid min-h-11 grid-cols-1 items-center gap-2 px-2 py-2 transition-colors hover:bg-muted/25 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_96px] md:gap-4"
                >
                  <span className="truncate font-mono text-xs font-medium text-foreground">
                    {item.key}
                  </span>

                  <div className="min-w-0">
                    {isEditing ? (
                      <div className="relative flex items-center">
                        <input
                          type={showEditVal ? "text" : "password"}
                          value={editingVal}
                          onChange={(e) => setEditingVal(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void handleRotateSave(item.key);
                            } else if (e.key === "Escape") {
                              setEditingKey(null);
                              setEditingVal("");
                            }
                          }}
                          disabled={busy}
                          placeholder="New secret value"
                          aria-label={`Rotate value for ${item.key}`}
                          className="h-7 w-full min-w-0 rounded border border-border-strong bg-card pr-7 pl-2 font-mono text-xs text-foreground outline-none focus:border-ring"
                        />
                        <button
                          type="button"
                          onClick={() => setShowEditVal((v) => !v)}
                          aria-label={showEditVal ? "Hide value" : "Show value"}
                          className="absolute right-1.5 cursor-pointer text-muted-foreground hover:text-foreground"
                        >
                          {showEditVal ? (
                            <EyeSlash className="size-3.5" weight="regular" />
                          ) : (
                            <Eye className="size-3.5" weight="regular" />
                          )}
                        </button>
                      </div>
                    ) : (
                      <span className="font-mono text-xs tracking-widest text-muted-foreground/75">
                        ••••••••
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1 md:justify-end">
                    {isEditing ? (
                      <>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          isDisabled={!editingVal || busy}
                          aria-label="Save rotated value"
                          onPress={() => void handleRotateSave(item.key)}
                        >
                          <Check className="size-3.5" weight="regular" />
                        </Button>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          isDisabled={busy}
                          aria-label="Cancel rotate"
                          onPress={() => {
                            setEditingKey(null);
                            setEditingVal("");
                          }}
                        >
                          <X className="size-3.5" weight="regular" />
                        </Button>
                      </>
                    ) : (
                      canEdit && (
                        <>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            isDisabled={busy}
                            aria-label={`Rotate ${item.key}`}
                            onPress={() => {
                              setEditingKey(item.key);
                              setEditingVal("");
                              setShowEditVal(false);
                            }}
                          >
                            <PencilSimple
                              className="size-3.5"
                              weight="regular"
                            />
                          </Button>
                          <ActionButton
                            size="icon-xs"
                            variant="ghost"
                            aria-label={`Delete ${item.key}`}
                            isDisabled={busy}
                            onAction={() => handleDelete(item.key)}
                            onError={(err) =>
                              toast.error(
                                err instanceof Error
                                  ? err.message
                                  : "Failed to delete secret",
                              )
                            }
                            className="text-muted-foreground hover:text-destructive"
                          >
                            <Trash className="size-3.5" weight="regular" />
                          </ActionButton>
                        </>
                      )
                    )}
                  </div>
                </div>
              );
            })}

            {canEdit && batchDrafts && (
              <>
                {batchDrafts.map((draft) => (
                  <div
                    key={draft.id}
                    className="grid min-h-11 grid-cols-1 items-center gap-2 bg-surface/50 px-2 py-2 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_96px] md:gap-4"
                  >
                    <input
                      type="text"
                      value={draft.key}
                      onChange={(e) =>
                        setBatchDrafts((prev) =>
                          prev
                            ? prev.map((d) =>
                                d.id === draft.id
                                  ? { ...d, key: e.target.value }
                                  : d,
                              )
                            : null,
                        )
                      }
                      placeholder="KEY"
                      className="h-7 w-full min-w-0 bg-transparent font-mono text-xs text-foreground outline-none"
                    />
                    <input
                      type="password"
                      value={draft.value}
                      onChange={(e) =>
                        setBatchDrafts((prev) =>
                          prev
                            ? prev.map((d) =>
                                d.id === draft.id
                                  ? { ...d, value: e.target.value }
                                  : d,
                              )
                            : null,
                        )
                      }
                      placeholder="value"
                      className="h-7 w-full min-w-0 bg-transparent font-mono text-xs text-foreground outline-none"
                    />
                    <div className="flex items-center md:justify-end">
                      <button
                        type="button"
                        onClick={() =>
                          setBatchDrafts((prev) => {
                            if (!prev) return null;
                            const next = prev.filter((d) => d.id !== draft.id);
                            return next.length > 0 ? next : null;
                          })
                        }
                        className="cursor-pointer p-1 text-muted-foreground hover:text-foreground"
                        aria-label="Remove pasted entry"
                      >
                        <X className="size-3.5" weight="regular" />
                      </button>
                    </div>
                  </div>
                ))}
                <div className="flex items-center justify-between bg-surface/60 px-2 py-2">
                  <span className="text-xs text-muted-foreground">
                    {
                      batchDrafts.filter(
                        (d) => d.key.trim() && d.value.length > 0,
                      ).length
                    }{" "}
                    ready to seal
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      isDisabled={busy}
                      onPress={() => setBatchDrafts(null)}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      isDisabled={busy}
                      onPress={() => void handleSaveBatch()}
                    >
                      {busy && <Spinner className="size-3" />}
                      Add{" "}
                      {
                        batchDrafts.filter(
                          (d) => d.key.trim() && d.value.length > 0,
                        ).length
                      }
                    </Button>
                  </div>
                </div>
              </>
            )}

            {canEdit && !batchDrafts && (
              <form
                onSubmit={handleAddSingle}
                className="grid min-h-11 grid-cols-1 items-center gap-2 bg-surface/35 px-2 py-2 transition-colors focus-within:bg-surface/75 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_96px] md:gap-4"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Plus
                    weight="regular"
                    className="size-3.5 shrink-0 text-muted-foreground/70"
                  />
                  <input
                    ref={keyInputRef}
                    type="text"
                    value={newKey}
                    onChange={(e) => setNewKey(e.target.value)}
                    onPaste={handleKeyPaste}
                    disabled={busy}
                    placeholder="KEY"
                    aria-label="New secret key"
                    data-testid="secret-store-key-input"
                    className="h-7 w-full min-w-0 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60"
                  />
                </div>

                <div className="relative flex items-center">
                  <input
                    type={showNewVal ? "text" : "password"}
                    value={newVal}
                    onChange={(e) => setNewVal(e.target.value)}
                    disabled={busy}
                    placeholder="secret value"
                    aria-label="New secret value"
                    data-testid="secret-store-value-input"
                    className="h-7 w-full min-w-0 bg-transparent pr-6 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60"
                  />
                  {newVal && (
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
                  )}
                </div>

                <div className="flex items-center md:justify-end">
                  <Button
                    type="submit"
                    size="xs"
                    variant={newKey.trim() && newVal ? "default" : "ghost"}
                    isDisabled={!newKey.trim() || !newVal || busy}
                    data-testid="secret-store-key-add"
                  >
                    {busy ? <Spinner className="size-3" /> : "Add"}
                  </Button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </PageSection>
  );
}

// ─── Store Detail View ──────────────────────────────────────────────

interface StoreDetailViewArgs {
  store: api.SecretStore;
  projects: readonly api.Project[];
  canManage: boolean;
  onBack: () => void;
  onDeleted: () => void;
}

function StoreDetailView({
  store,
  projects,
  canManage,
  onBack,
  onDeleted,
}: StoreDetailViewArgs) {
  const [draftAccess, setDraftAccess] = useState<api.SecretStoreAccess>(
    () => store.spec.access ?? {},
  );
  const updateStore = useMutation(api.secretStores.update);
  const deleteStore = useMutation(api.secretStores.remove);

  const isAccessDirty =
    normalizeAccessForCompare(draftAccess) !==
    normalizeAccessForCompare(store.spec.access);

  const handleSaveAccess = () => {
    if (!canManage || !isAccessDirty || updateStore.isPending) return;
    updateStore.mutate(
      { store: store.name, access: draftAccess },
      {
        onError: (err) =>
          toast.error(
            err instanceof Error ? err.message : "Failed to update access",
          ),
      },
    );
  };

  const handleDeleteStore = async () => {
    if (!canManage || deleteStore.isPending) return;
    await deleteStore.mutateAsync(store.name);
    onDeleted();
  };

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className="size-3.5" weight="regular" />
          Secret stores
        </button>

        <PageHeader
          title={
            <span className="inline-flex items-center gap-2.5">
              <span>{store.spec.displayName || store.name}</span>
              <StatusBadge tone={storePhaseTone(store.status.phase)}>
                {store.status.phase || "Pending"}
              </StatusBadge>
            </span>
          }
          description={`${store.name} · ${store.spec.provider}`}
          actions={
            canManage ? (
              <ActionButton
                size="sm"
                variant="outline"
                isDisabled={deleteStore.isPending}
                onAction={handleDeleteStore}
                onError={(err) =>
                  toast.error(
                    err instanceof Error
                      ? err.message
                      : "Failed to delete secret store",
                  )
                }
                data-testid="secret-store-delete"
                className="text-destructive hover:text-destructive"
              >
                <Trash className="size-3.5" weight="regular" />
                Delete store
              </ActionButton>
            ) : undefined
          }
        />
      </div>

      <StoreKeysSection store={store} canManage={canManage} />

      <PageSection
        title="Access"
        description="Choose which projects and environments may reference keys from this store."
      >
        <SectionCard>
          <SectionCardContent>
            <AccessPolicyEditor
              value={draftAccess}
              onChange={setDraftAccess}
              projects={projects}
              disabled={!canManage || updateStore.isPending}
            />
          </SectionCardContent>
          {canManage && (
            <SectionCardFooter>
              <span className="text-xs text-muted-foreground">
                {isAccessDirty ? "Unsaved changes" : "Up to date"}
              </span>
              <div className="flex items-center gap-2">
                {isAccessDirty && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    isDisabled={updateStore.isPending}
                    onPress={() => setDraftAccess(store.spec.access ?? {})}
                  >
                    Discard
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  isDisabled={!isAccessDirty || updateStore.isPending}
                  onPress={handleSaveAccess}
                  data-testid="secret-store-access-save"
                >
                  {updateStore.isPending && <Spinner className="size-3.5" />}
                  Save access
                </Button>
              </div>
            </SectionCardFooter>
          )}
        </SectionCard>
      </PageSection>
    </div>
  );
}

// ─── Create Store Dialog ────────────────────────────────────────────

interface CreateSecretStoreDialogArgs {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  providers: readonly api.SecretStoreProviderSummary[];
  projects: readonly api.Project[];
  onCreated: (store: api.SecretStore) => void;
}

function CreateSecretStoreDialog({
  open,
  onOpenChange,
  providers,
  projects,
  onCreated,
}: CreateSecretStoreDialogArgs) {
  const defaultProvider =
    providers.find((p) => p.available)?.id ?? "kubernetes";
  const [displayName, setDisplayName] = useState("");
  const [name, setName] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [provider, setProvider] = useState(defaultProvider);
  const [access, setAccess] = useState<api.SecretStoreAccess>({});
  const [formError, setFormError] = useState<string | null>(null);

  const createStore = useMutation(api.secretStores.create);

  const reset = () => {
    setDisplayName("");
    setName("");
    setSlugTouched(false);
    setProvider(providers.find((p) => p.available)?.id ?? "kubernetes");
    setAccess({});
    setFormError(null);
  };

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen) reset();
    onOpenChange(nextOpen);
  };

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const cleanName = name.trim().toLowerCase();
    if (!cleanName) {
      setFormError("Store name is required.");
      return;
    }
    if (cleanName === "default") {
      setFormError("The name 'default' is reserved for the built-in vault.");
      return;
    }
    setFormError(null);
    createStore.mutate(
      {
        name: cleanName,
        displayName: displayName.trim() || undefined,
        provider,
        access,
      },
      {
        onSuccess: (created) => {
          reset();
          onOpenChange(false);
          onCreated(created);
        },
        onError: (err) => {
          setFormError(
            err instanceof Error
              ? err.message
              : "Failed to create secret store",
          );
        },
      },
    );
  };

  return (
    <Dialog
      isOpen={open}
      onOpenChange={handleClose}
      isDismissable={!createStore.isPending}
      className="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-lg"
    >
      <form
        onSubmit={handleSubmit}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <DialogHeader className="shrink-0">
          <DialogTitle>Add secret store</DialogTitle>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto py-3 pr-1">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel>Display name</FieldLabel>
              <Input
                inputSize="sm"
                value={displayName}
                onChange={(e) => {
                  const val = e.target.value;
                  setDisplayName(val);
                  if (!slugTouched) {
                    setName(slugifyStoreName(val));
                  }
                }}
                placeholder="Shared Payments"
                data-testid="secret-store-display-name"
              />
            </Field>
            <Field>
              <FieldLabel>Slug</FieldLabel>
              <Input
                inputSize="sm"
                value={name}
                onChange={(e) => {
                  setSlugTouched(true);
                  setName(e.target.value.toLowerCase());
                }}
                placeholder="shared-payments"
                className="font-mono"
                data-testid="secret-store-name"
              />
              <FieldDescription>
                Lowercase letters, digits, and hyphens (max 32 chars).
              </FieldDescription>
            </Field>
          </div>

          <Field>
            <FieldLabel>Provider</FieldLabel>
            <div className="space-y-1.5">
              {providers.map((prov) => {
                const selected = provider === prov.id;
                return (
                  <button
                    key={prov.id}
                    type="button"
                    disabled={!prov.available}
                    onClick={() => prov.available && setProvider(prov.id)}
                    data-testid={`secret-store-provider-${prov.id}`}
                    className={cn(
                      "flex w-full items-start justify-between gap-3 rounded-md border px-3 py-2.5 text-left transition-colors",
                      prov.available
                        ? "cursor-pointer hover:bg-muted/30"
                        : "cursor-not-allowed opacity-55",
                      selected && prov.available
                        ? "border-foreground/40 bg-muted/30"
                        : "border-border",
                    )}
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-medium text-foreground">
                          {prov.displayName}
                        </span>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {prov.id}
                        </span>
                      </div>
                      {prov.description && (
                        <p className="text-[11px] text-muted-foreground">
                          {prov.description}
                        </p>
                      )}
                      {!prov.available && prov.unavailableReason && (
                        <p className="text-[11px] text-severity-warning-text">
                          {prov.unavailableReason}
                        </p>
                      )}
                    </div>
                    {!prov.available && (
                      <StatusBadge tone="neutral" className="shrink-0">
                        Unavailable
                      </StatusBadge>
                    )}
                  </button>
                );
              })}
            </div>
          </Field>

          <Field>
            <FieldLabel>Access</FieldLabel>
            <AccessPolicyEditor
              value={access}
              onChange={setAccess}
              projects={projects}
              disabled={createStore.isPending}
            />
          </Field>

          {formError && <FieldError>{formError}</FieldError>}
        </div>

        <DialogFooter className="shrink-0 border-t border-border/70 pt-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            isDisabled={createStore.isPending}
            onPress={() => handleClose(false)}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            isDisabled={!name.trim() || createStore.isPending}
            data-testid="secret-store-create-submit"
          >
            {createStore.isPending && <Spinner className="size-3.5" />}
            Create store
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

// ─── Main Manage → Secrets Page ─────────────────────────────────────

export default function SecretStoresPage() {
  const canGlobal = useGlobalCan();
  const canList = canGlobal("secretStores.list");
  const canManage = canGlobal("secretStores.manage");

  const storesQuery = useQuery({
    ...api.secretStores.list(),
    enabled: canList,
  });
  const providersQuery = useQuery({
    ...api.secretStores.providers(),
    enabled: canList,
  });
  const projectsQuery = useQuery({
    ...api.projects.list(),
    enabled: canList,
  });

  const [selectedStoreName, setSelectedStoreName] = useState<string | null>(
    null,
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [query, setQuery] = useState("");

  const stores = useMemo(() => storesQuery.data ?? [], [storesQuery.data]);
  const providers = useMemo(
    () => providersQuery.data ?? [],
    [providersQuery.data],
  );
  const projects = useMemo(
    () => projectsQuery.data ?? [],
    [projectsQuery.data],
  );

  const selectedStore = useMemo(
    () => stores.find((s) => s.name === selectedStoreName) ?? null,
    [stores, selectedStoreName],
  );

  const filteredStores = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return stores;
    return stores.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.spec.displayName ?? "").toLowerCase().includes(q) ||
        s.spec.provider.toLowerCase().includes(q),
    );
  }, [stores, query]);

  if (!canList) {
    return (
      <ErrorState
        tone="neutral"
        title="Access denied"
        message="You don't have permission to view shared secret stores."
      />
    );
  }

  if (selectedStore) {
    return (
      <StoreDetailView
        key={selectedStore.name}
        store={selectedStore}
        projects={projects}
        canManage={canManage}
        onBack={() => setSelectedStoreName(null)}
        onDeleted={() => setSelectedStoreName(null)}
      />
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Secrets"
        description="Shared secret stores and pluggable backends scoped by project or label."
        actions={
          canManage ? (
            <Button
              size="sm"
              onPress={() => setCreateOpen(true)}
              data-testid="secret-store-add-button"
            >
              <Plus className="size-3.5" weight="regular" />
              Add secret store
            </Button>
          ) : undefined
        }
      />

      {stores.length > 5 && (
        <SearchInput
          value={query}
          onValueChange={setQuery}
          placeholder="Filter secret stores..."
          aria-label="Filter secret stores"
          className="w-full sm:w-64"
        />
      )}

      {storesQuery.isLoading ? (
        <div className="space-y-2 border-t border-border pt-3">
          {["s1", "s2"].map((k) => (
            <Skeleton key={k} className="h-12 w-full rounded-md" />
          ))}
        </div>
      ) : storesQuery.isError ? (
        <ErrorState
          title="Unable to load secret stores"
          error={storesQuery.error}
          onRetry={() => void storesQuery.refetch()}
        />
      ) : stores.length === 0 ? (
        <div className="border-t border-border">
          <EmptyState
            icon={<LockKey weight="regular" />}
            title="No shared secret stores"
            description="Create a shared store to share secrets across selected projects or label-matched environments."
            action={
              canManage ? (
                <Button
                  size="sm"
                  onPress={() => setCreateOpen(true)}
                  data-testid="secret-store-empty-add"
                >
                  <Plus className="size-3.5" weight="regular" />
                  Add secret store
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <div>
          <div className="hidden grid-cols-[minmax(0,1.3fr)_120px_minmax(0,1.4fr)_80px_90px] items-center gap-4 px-2 pb-2 text-xs text-muted-foreground md:grid">
            <span>Store</span>
            <span>Provider</span>
            <span>Access</span>
            <span className="text-right">Keys</span>
            <span className="text-right">Status</span>
          </div>
          <div className="divide-y divide-border border-y border-border">
            {filteredStores.map((store) => (
              <button
                key={store.name}
                type="button"
                onClick={() => setSelectedStoreName(store.name)}
                data-testid="secret-store-row"
                data-store-name={store.name}
                className="grid min-h-12 w-full cursor-pointer grid-cols-1 items-center gap-2 px-2 py-2.5 text-left transition-colors hover:bg-muted/30 md:grid-cols-[minmax(0,1.3fr)_120px_minmax(0,1.4fr)_80px_90px] md:gap-4"
              >
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-foreground">
                    {store.spec.displayName || store.name}
                  </div>
                  <div className="truncate font-mono text-[11px] text-muted-foreground">
                    {store.name}
                  </div>
                </div>

                <span className="font-mono text-xs text-muted-foreground">
                  {store.spec.provider}
                </span>

                <span className="truncate text-xs text-muted-foreground">
                  {describeAccess(store.spec.access)}
                </span>

                <span className="font-mono text-xs text-muted-foreground tabular-nums md:text-right">
                  {store.status.keyCount ?? 0}
                </span>

                <div className="flex md:justify-end">
                  <StatusBadge tone={storePhaseTone(store.status.phase)}>
                    {store.status.phase || "Pending"}
                  </StatusBadge>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      <CreateSecretStoreDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        providers={providers}
        projects={projects}
        onCreated={(created) => setSelectedStoreName(created.name)}
      />
    </div>
  );
}
