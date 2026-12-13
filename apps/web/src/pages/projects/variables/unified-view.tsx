import {
  Button,
  CopyButton,
  EmptyState,
  ErrorState,
  PageHeader,
  SearchInput,
  Skeleton,
  Spinner,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@moonrake/ui";
import {
  Check,
  Eye,
  EyeSlash,
  Globe,
  LockKey,
  PencilSimple,
  Plus,
  Stack,
  Trash,
  X,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import type { MergedEnvVarRow, MergedSecretRow } from "@/components/changeset";
import type * as api from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  type UnifiedSecretRow,
  type UnifiedVariableRow,
  variablesEnv,
} from "./env-format";

const TAB_TRIGGER_CLASSES =
  "-mb-px h-full flex-none px-0.5 text-[13.5px] font-medium group-data-horizontal/tabs:after:h-[2px]";

function stagedRowClasses(
  state?: "added" | "modified" | "removing" | "create" | "update" | "delete",
): string {
  switch (state) {
    case "added":
    case "create":
      return "bg-severity-success/[0.06] hover:bg-severity-success/[0.10]";
    case "modified":
    case "update":
      return "bg-severity-warning/[0.06] hover:bg-severity-warning/[0.10]";
    case "removing":
    case "delete":
      return "bg-severity-critical/[0.06] opacity-75 hover:bg-severity-critical/[0.10]";
    default:
      return "hover:bg-muted/25";
  }
}

function stagedLabel(
  state?: "added" | "modified" | "removing" | "create" | "update" | "delete",
): string | null {
  switch (state) {
    case "added":
    case "create":
      return "added";
    case "modified":
    case "update":
      return "modified";
    case "removing":
    case "delete":
      return "removed";
    default:
      return null;
  }
}

export type VariableScope = "environment" | "project";

export interface UnifiedVariablesViewArgs {
  activeEnvLabel: string;
  hasActiveEnv: boolean;
  canProject: boolean;
  canEnv: boolean;
  canListProjectSecrets: boolean;
  canManageProjectSecrets: boolean;
  canListEnvSecrets: boolean;
  canManageEnvSecrets: boolean;
  projectLoading: boolean;
  envLoading: boolean;
  secretsLoading: boolean;
  secretsError: Error | null;
  onRetrySecrets: () => void;
  projectVars: readonly api.EnvVar[];
  effectiveEnvVars: readonly api.EnvVar[];
  envVarRows: readonly MergedEnvVarRow[];
  projectSecrets: readonly api.SecretKey[];
  envSecretRows: readonly MergedSecretRow[];
  sharedSecrets?: readonly api.SharedSecretKey[];
  projectBusy: boolean;
  envBusy: boolean;
  secretBusy: boolean;
  onSaveVariable: (args: {
    scope: VariableScope;
    name: string;
    value: string;
  }) => Promise<boolean>;
  onSaveVariables: (args: {
    scope: VariableScope;
    variables: api.EnvVar[];
  }) => Promise<boolean>;
  onRemoveVariable: (args: { scope: VariableScope; name: string }) => void;
  onSaveSecrets: (args: {
    scope: VariableScope;
    values: Record<string, string>;
  }) => Promise<boolean>;
  onRemoveSecret: (args: { scope: VariableScope; key: string }) => void;
}

interface VariableEntryDraft {
  id: string;
  name: string;
  value: string;
}

interface SecretEntryDraft {
  id: string;
  key: string;
  value: string;
}

export function UnifiedVariablesView({
  activeEnvLabel,
  hasActiveEnv,
  canProject,
  canEnv,
  canListProjectSecrets,
  canManageProjectSecrets,
  canListEnvSecrets,
  canManageEnvSecrets,
  projectLoading,
  envLoading,
  secretsLoading,
  secretsError,
  onRetrySecrets,
  projectVars,
  effectiveEnvVars,
  envVarRows,
  projectSecrets,
  envSecretRows,
  sharedSecrets = [],
  projectBusy,
  envBusy,
  secretBusy,
  onSaveVariable,
  onSaveVariables,
  onRemoveVariable,
  onSaveSecrets,
  onRemoveSecret,
}: UnifiedVariablesViewArgs) {
  const [searchParams, setSearchParams] = useSearchParams();
  const canShowSecrets =
    (hasActiveEnv && canListEnvSecrets) || canListProjectSecrets;
  const activeTab: "variables" | "secrets" =
    searchParams.get("tab") === "secrets" && canShowSecrets
      ? "secrets"
      : "variables";

  const selectTab = (next: "variables" | "secrets") => {
    setSearchParams(
      (prev) => {
        const updated = new URLSearchParams(prev);
        if (next === "variables") updated.delete("tab");
        else updated.set("tab", next);
        return updated;
      },
      { replace: true },
    );
  };

  const [varQuery, setVarQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<
    "environment" | "project" | "all"
  >(hasActiveEnv ? "environment" : "project");
  const [secretQuery, setSecretQuery] = useState("");
  const [secretScopeFilter, setSecretScopeFilter] = useState<
    "environment" | "project" | "shared" | "all"
  >(hasActiveEnv && canListEnvSecrets ? "environment" : "project");

  // Integrated inline variable state
  const [inlineKey, setInlineKey] = useState("");
  const [inlineVal, setInlineVal] = useState("");
  const [inlineScopeOverride, setInlineScopeOverride] = useState<VariableScope>(
    canEnv ? "environment" : "project",
  );
  const [inlineEdit, setInlineEdit] = useState<{
    scope: VariableScope;
    name: string;
    value: string;
  } | null>(null);
  const inlineBatchIdRef = useRef(1);
  const [inlineBatch, setInlineBatch] = useState<VariableEntryDraft[] | null>(
    null,
  );
  const [recentVarKeys, setRecentVarKeys] = useState<string[]>([]);
  const [recentSecretKeys, setRecentSecretKeys] = useState<string[]>([]);
  const inlineKeyRef = useRef<HTMLInputElement>(null);
  const inlineValRef = useRef<HTMLInputElement>(null);
  const inlineEditValRef = useRef<HTMLInputElement>(null);

  // Integrated inline flat secret composer & inline rotate/override
  const [inlineSecKey, setInlineSecKey] = useState("");
  const [inlineSecVal, setInlineSecVal] = useState("");
  const [showInlineSecVal, setShowInlineSecVal] = useState(false);
  const [inlineSecScopeOverride, setInlineSecScopeOverride] =
    useState<VariableScope>(canManageEnvSecrets ? "environment" : "project");
  const inlineSecBatchIdRef = useRef(1);
  const [inlineSecBatch, setInlineSecBatch] = useState<
    SecretEntryDraft[] | null
  >(null);
  const [inlineSecEdit, setInlineSecEdit] = useState<{
    scope: VariableScope;
    key: string;
    value: string;
    showValue: boolean;
    mode: "rotate" | "override";
  } | null>(null);
  const inlineSecKeyRef = useRef<HTMLInputElement>(null);
  const inlineSecValRef = useRef<HTMLInputElement>(null);
  const inlineSecEditValRef = useRef<HTMLInputElement>(null);

  const unifiedRows = useMemo(
    () =>
      variablesEnv.mergeUnifiedVariables({
        projectVars,
        envVarRows,
      }),
    [projectVars, envVarRows],
  );

  const envOnlyRows = useMemo(
    () => unifiedRows.filter((row) => row.scope === "environment"),
    [unifiedRows],
  );

  const envVarNameSet = useMemo(
    () => new Set(effectiveEnvVars.map((v) => v.name)),
    [effectiveEnvVars],
  );

  const projectOnlyRows = useMemo<
    Array<UnifiedVariableRow & { overriddenByEnv: boolean }>
  >(() => {
    const scope: VariableScope = "project";
    return [...projectVars]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((v) => ({
        name: v.name,
        value: v.value ?? "",
        scope,
        overridesProject: false,
        overriddenByEnv: envVarNameSet.has(v.name),
      }));
  }, [projectVars, envVarNameSet]);

  const activeScopeRows = useMemo<
    Array<UnifiedVariableRow & { overriddenByEnv?: boolean }>
  >(() => {
    const base =
      scopeFilter === "environment"
        ? envOnlyRows
        : scopeFilter === "project"
          ? projectOnlyRows
          : unifiedRows;
    return variablesEnv.orderWithRecent({
      items: base,
      recentKeys: recentVarKeys,
      getKey: (row) => `${row.scope}:${row.name}`,
    });
  }, [scopeFilter, envOnlyRows, projectOnlyRows, unifiedRows, recentVarKeys]);

  const filteredVars = useMemo(() => {
    const q = varQuery.trim().toLowerCase();
    if (!q) return activeScopeRows;
    return activeScopeRows.filter(
      (row) =>
        row.name.toLowerCase().includes(q) ||
        row.value.toLowerCase().includes(q),
    );
  }, [activeScopeRows, varQuery]);

  const unifiedSecretRows = useMemo(
    () =>
      variablesEnv.mergeUnifiedSecrets({
        projectSecrets,
        envSecretRows,
        sharedSecrets,
      }),
    [projectSecrets, envSecretRows, sharedSecrets],
  );

  const envOnlySecretRows = useMemo(
    () => unifiedSecretRows.filter((row) => row.scope === "environment"),
    [unifiedSecretRows],
  );

  const envSecretKeySet = useMemo(
    () =>
      new Set(
        envSecretRows
          .filter((r) => r.stagedOp !== "delete")
          .map((r) => r.secretKey.key),
      ),
    [envSecretRows],
  );

  const projectSecretKeySet = useMemo(
    () => new Set(projectSecrets.map((s) => s.key)),
    [projectSecrets],
  );

  const projectOnlySecretRows = useMemo<
    Array<UnifiedSecretRow & { overriddenByEnv: boolean }>
  >(() => {
    const scope: VariableScope = "project";
    return [...projectSecrets]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((s) => ({
        key: s.key,
        scope,
        overridesProject: false,
        overriddenByEnv: envSecretKeySet.has(s.key),
        updatedAt: s.updatedAt,
      }));
  }, [projectSecrets, envSecretKeySet]);

  const sharedOnlySecretRows = useMemo<
    Array<
      UnifiedSecretRow & {
        overriddenByEnv?: boolean;
        overriddenByProject?: boolean;
      }
    >
  >(() => {
    const byKey = new Map<string, api.SharedSecretKey[]>();
    for (const s of sharedSecrets) {
      const list = byKey.get(s.key);
      if (list) list.push(s);
      else byKey.set(s.key, [s]);
    }
    const out: Array<
      UnifiedSecretRow & {
        overriddenByEnv?: boolean;
        overriddenByProject?: boolean;
      }
    > = [];
    for (const [key, matches] of byKey) {
      const sorted = [...matches].sort((a, b) =>
        a.store.localeCompare(b.store),
      );
      const first = sorted[0];
      if (!first) continue;
      out.push({
        key,
        scope: "store",
        store: first.store,
        storeDisplayName: first.storeDisplayName,
        overridesProject: false,
        ambiguousStores:
          sorted.length > 1 ? sorted.map((m) => m.store) : undefined,
        overriddenByEnv: envSecretKeySet.has(key),
        overriddenByProject:
          !envSecretKeySet.has(key) && projectSecretKeySet.has(key),
        updatedAt: first.updatedAt,
      });
    }
    out.sort((a, b) => a.key.localeCompare(b.key));
    return out;
  }, [sharedSecrets, envSecretKeySet, projectSecretKeySet]);

  const activeScopeSecretRows = useMemo<
    Array<
      UnifiedSecretRow & {
        overriddenByEnv?: boolean;
        overriddenByProject?: boolean;
      }
    >
  >(() => {
    const base =
      secretScopeFilter === "environment"
        ? envOnlySecretRows
        : secretScopeFilter === "project"
          ? projectOnlySecretRows
          : secretScopeFilter === "shared"
            ? sharedOnlySecretRows
            : unifiedSecretRows;
    return variablesEnv.orderWithRecent({
      items: base,
      recentKeys: recentSecretKeys,
      getKey: (row) => `${row.scope}:${row.key}`,
    });
  }, [
    secretScopeFilter,
    envOnlySecretRows,
    projectOnlySecretRows,
    sharedOnlySecretRows,
    unifiedSecretRows,
    recentSecretKeys,
  ]);

  const filteredSecrets = useMemo(() => {
    const q = secretQuery.trim().toLowerCase();
    if (!q) return activeScopeSecretRows;
    return activeScopeSecretRows.filter((row) =>
      row.key.toLowerCase().includes(q),
    );
  }, [activeScopeSecretRows, secretQuery]);

  const canManageAnySecret =
    canManageProjectSecrets || (hasActiveEnv && canManageEnvSecrets);
  const secretComposerScope: VariableScope =
    secretScopeFilter === "project" && canManageProjectSecrets
      ? "project"
      : secretScopeFilter === "environment" &&
          hasActiveEnv &&
          canManageEnvSecrets
        ? "environment"
        : inlineSecScopeOverride === "project" && canManageProjectSecrets
          ? "project"
          : hasActiveEnv && canManageEnvSecrets
            ? "environment"
            : "project";

  const canUseSecretComposer =
    secretScopeFilter === "shared"
      ? false
      : secretComposerScope === "environment"
        ? hasActiveEnv && canManageEnvSecrets
        : canManageProjectSecrets;

  const canAddAnyVar = canProject || (hasActiveEnv && canEnv);
  const isVarsLoading = projectLoading || envLoading;
  const anyVarBusy = projectBusy || envBusy;

  // Target scope for the integrated inline composer: follows active filter
  const composerScope: VariableScope =
    scopeFilter === "project" && canProject
      ? "project"
      : scopeFilter === "environment" && hasActiveEnv && canEnv
        ? "environment"
        : inlineScopeOverride === "project" && canProject
          ? "project"
          : hasActiveEnv && canEnv
            ? "environment"
            : "project";

  const canUseInlineComposer =
    composerScope === "environment" ? hasActiveEnv && canEnv : canProject;

  const toBatchDrafts = (parsed: api.EnvVar[]): VariableEntryDraft[] =>
    parsed.map((v) => {
      const id = `ib-${inlineBatchIdRef.current}`;
      inlineBatchIdRef.current += 1;
      return { id, name: v.name, value: v.value ?? "" };
    });

  const inlineEditKey = inlineEdit
    ? `${inlineEdit.scope}:${inlineEdit.name}`
    : null;
  useEffect(() => {
    if (inlineEditKey) inlineEditValRef.current?.focus();
  }, [inlineEditKey]);

  const inlineSecEditKey = inlineSecEdit
    ? `${inlineSecEdit.scope}:${inlineSecEdit.key}`
    : null;
  useEffect(() => {
    if (inlineSecEditKey) inlineSecEditValRef.current?.focus();
  }, [inlineSecEditKey]);

  // Page-level multi-line paste: pasting KEY=VALUE lines anywhere on the
  // Variables or Secrets tab expands them inline inside the list.
  useEffect(() => {
    const canPasteHere =
      (activeTab === "variables" && canAddAnyVar) ||
      (activeTab === "secrets" && canManageAnySecret);
    if (!canPasteHere) return;
    const handleWindowPaste = (e: ClipboardEvent) => {
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      const raw = e.clipboardData?.getData("text") ?? "";
      if (!raw.includes("=")) return;
      const parsed = variablesEnv.parseDotEnv(raw);
      if (parsed.length === 0) return;
      e.preventDefault();
      if (activeTab === "variables") {
        setInlineBatch((prev) => {
          const added = parsed.map((v) => {
            const id = `ib-${inlineBatchIdRef.current}`;
            inlineBatchIdRef.current += 1;
            return { id, name: v.name, value: v.value ?? "" };
          });
          return prev ? [...prev, ...added] : added;
        });
      } else {
        setInlineSecBatch((prev) => {
          const added = parsed.map((v) => {
            const id = `isb-${inlineSecBatchIdRef.current}`;
            inlineSecBatchIdRef.current += 1;
            return { id, key: v.name, value: v.value ?? "" };
          });
          return prev ? [...prev, ...added] : added;
        });
      }
    };
    window.addEventListener("paste", handleWindowPaste);
    return () => window.removeEventListener("paste", handleWindowPaste);
  }, [activeTab, canAddAnyVar, canManageAnySecret]);

  const handleEditRow = (row: UnifiedVariableRow) => {
    setInlineEdit({
      scope: row.scope,
      name: row.name,
      value: row.value,
    });
  };

  const handleSaveInlineEdit = async () => {
    if (!inlineEdit || anyVarBusy) return;
    const saved = await onSaveVariable(inlineEdit);
    if (saved) setInlineEdit(null);
  };

  const markRecentVars = (scope: VariableScope, names: readonly string[]) => {
    const existingSet =
      scope === "environment"
        ? new Set(effectiveEnvVars.map((v) => v.name))
        : new Set(projectVars.map((v) => v.name));
    const newlyInserted = names
      .filter((name) => !existingSet.has(name))
      .map((name) => `${scope}:${name}`);
    if (newlyInserted.length === 0) return;
    setRecentVarKeys((prev) => [
      ...prev.filter((k) => !newlyInserted.includes(k)),
      ...newlyInserted,
    ]);
  };

  const handleInlineSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = inlineKey.trim();
    if (!trimmed || anyVarBusy) return;
    const saved = await onSaveVariable({
      scope: composerScope,
      name: trimmed,
      value: inlineVal,
    });
    if (saved) {
      markRecentVars(composerScope, [trimmed]);
      if (
        varQuery.trim() &&
        !trimmed.toLowerCase().includes(varQuery.trim().toLowerCase()) &&
        !inlineVal.toLowerCase().includes(varQuery.trim().toLowerCase())
      ) {
        setVarQuery("");
      }
      setInlineKey("");
      setInlineVal("");
      inlineKeyRef.current?.focus();
    }
  };

  const handleInlineKeyPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const raw = e.clipboardData.getData("text");
    if (!raw.includes("=")) return;
    const parsed = variablesEnv.parseDotEnv(raw);
    if (parsed.length === 0) return;
    e.preventDefault();
    if (parsed.length === 1) {
      const only = parsed[0];
      if (!only) return;
      setInlineKey(only.name);
      setInlineVal(only.value ?? "");
      inlineValRef.current?.focus();
      return;
    }
    setInlineBatch(toBatchDrafts(parsed));
    setInlineKey("");
    setInlineVal("");
  };

  const handleSaveInlineBatch = async () => {
    if (!inlineBatch || anyVarBusy) return;
    const variables: api.EnvVar[] = inlineBatch
      .filter((item) => item.name.trim().length > 0)
      .map((item) => ({ name: item.name.trim(), value: item.value }));
    if (variables.length === 0) return;
    const saved = await onSaveVariables({ scope: composerScope, variables });
    if (saved) {
      markRecentVars(
        composerScope,
        variables.map((v) => v.name),
      );
      setVarQuery("");
      setInlineBatch(null);
      inlineKeyRef.current?.focus();
    }
  };

  const handleInlineSecretKeyPaste = (
    e: React.ClipboardEvent<HTMLInputElement>,
  ) => {
    const raw = e.clipboardData.getData("text");
    if (!raw.includes("=")) return;
    const parsed = variablesEnv.parseDotEnv(raw);
    if (parsed.length === 0) return;
    e.preventDefault();
    if (parsed.length === 1) {
      const only = parsed[0];
      if (!only) return;
      setInlineSecKey(only.name);
      setInlineSecVal(only.value ?? "");
      inlineSecValRef.current?.focus();
      return;
    }
    const drafts: SecretEntryDraft[] = parsed.map((v) => {
      const id = `isb-${inlineSecBatchIdRef.current}`;
      inlineSecBatchIdRef.current += 1;
      return { id, key: v.name, value: v.value ?? "" };
    });
    setInlineSecBatch(drafts);
    setInlineSecKey("");
    setInlineSecVal("");
  };

  const markRecentSecrets = (scope: VariableScope, keys: readonly string[]) => {
    const existingSet =
      scope === "environment"
        ? new Set(envSecretRows.map((r) => r.secretKey.key))
        : new Set(projectSecrets.map((s) => s.key));
    const newlyInserted = keys
      .filter((k) => !existingSet.has(k))
      .map((k) => `${scope}:${k}`);
    if (newlyInserted.length === 0) return;
    setRecentSecretKeys((prev) => [
      ...prev.filter((k) => !newlyInserted.includes(k)),
      ...newlyInserted,
    ]);
  };

  const submitInlineSecretBatch = async () => {
    if (!inlineSecBatch || secretBusy) return;
    const values: Record<string, string> = {};
    for (const entry of inlineSecBatch) {
      const k = entry.key.trim();
      if (k && entry.value) values[k] = entry.value;
    }
    const keys = Object.keys(values);
    if (keys.length === 0) return;
    const saved = await onSaveSecrets({ scope: secretComposerScope, values });
    if (saved) {
      markRecentSecrets(secretComposerScope, keys);
      setSecretQuery("");
      setInlineSecBatch(null);
      inlineSecKeyRef.current?.focus();
    }
  };

  const handleInlineSecretSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (secretBusy) return;
    if (inlineSecBatch) {
      await submitInlineSecretBatch();
      return;
    }
    const key = inlineSecKey.trim();
    if (!key || !inlineSecVal) return;
    const saved = await onSaveSecrets({
      scope: secretComposerScope,
      values: { [key]: inlineSecVal },
    });
    if (saved) {
      markRecentSecrets(secretComposerScope, [key]);
      if (
        secretQuery.trim() &&
        !key.toLowerCase().includes(secretQuery.trim().toLowerCase())
      ) {
        setSecretQuery("");
      }
      setInlineSecKey("");
      setInlineSecVal("");
      setShowInlineSecVal(false);
      inlineSecKeyRef.current?.focus();
    }
  };

  const handleSaveInlineSecretEdit = async () => {
    if (!inlineSecEdit?.value || secretBusy) return;
    const saved = await onSaveSecrets({
      scope: inlineSecEdit.scope,
      values: { [inlineSecEdit.key]: inlineSecEdit.value },
    });
    if (saved) {
      if (inlineSecEdit.mode === "override") {
        markRecentSecrets(inlineSecEdit.scope, [inlineSecEdit.key]);
      }
      setInlineSecEdit(null);
    }
  };

  const scopeFilterOptions: Array<{
    id: "environment" | "project" | "all";
    label: string;
    count: number;
  }> = [
    { id: "environment", label: "Environment", count: envOnlyRows.length },
    { id: "project", label: "Project", count: projectOnlyRows.length },
    { id: "all", label: "All", count: unifiedRows.length },
  ];

  const inlineExists =
    composerScope === "environment"
      ? effectiveEnvVars.some((v) => v.name === inlineKey.trim())
      : projectVars.some((v) => v.name === inlineKey.trim());

  const validInlineBatchCount =
    inlineBatch?.filter((item) => item.name.trim().length > 0).length ?? 0;

  const varGridCols =
    scopeFilter === "all"
      ? "md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_160px_84px]"
      : "md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_84px]";

  const secretScopeFilterOptions: Array<{
    id: "environment" | "project" | "shared" | "all";
    label: string;
    count: number;
  }> = [
    ...(hasActiveEnv && canListEnvSecrets
      ? [
          {
            id: "environment" as const,
            label: "Environment",
            count: envOnlySecretRows.length,
          },
        ]
      : []),
    ...(canListProjectSecrets
      ? [
          {
            id: "project" as const,
            label: "Project",
            count: projectOnlySecretRows.length,
          },
        ]
      : []),
    ...(sharedOnlySecretRows.length > 0
      ? [
          {
            id: "shared" as const,
            label: "Shared",
            count: sharedOnlySecretRows.length,
          },
        ]
      : []),
    ...((hasActiveEnv && canListEnvSecrets && canListProjectSecrets) ||
    sharedOnlySecretRows.length > 0
      ? [{ id: "all" as const, label: "All", count: unifiedSecretRows.length }]
      : []),
  ];

  const showSecretScopeCol =
    secretScopeFilter === "all" || secretScopeFilter === "shared";

  const secretGridCols = showSecretScopeCol
    ? "md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_160px_84px]"
    : "md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_84px]";

  const secretComposerTestPrefix =
    secretComposerScope === "project" ? "project-secret" : "env-secret";

  const inlineSecExists =
    secretComposerScope === "environment"
      ? envSecretRows.some(
          (r) =>
            r.secretKey.key === inlineSecKey.trim() && r.stagedOp !== "delete",
        )
      : projectSecrets.some((s) => s.key === inlineSecKey.trim());

  const validInlineSecBatchCount =
    inlineSecBatch?.filter(
      (item) => item.key.trim().length > 0 && item.value.length > 0,
    ).length ?? 0;

  const composerTestPrefix =
    composerScope === "project" ? "project-var" : "env-var";

  return (
    <Tabs
      selectedKey={activeTab}
      className="gap-0"
      onSelectionChange={(key) => {
        selectTab(String(key) === "secrets" ? "secrets" : "variables");
      }}
    >
      <PageHeader
        title="Variables & Secrets"
        description="Shared environment variables and write-only secrets."
        tabs={
          <TabsList
            variant="line"
            className="gap-6 p-0 group-data-horizontal/tabs:h-10"
          >
            <TabsTrigger
              id="variables"
              className={TAB_TRIGGER_CLASSES}
              data-testid="variables-tab-variables"
            >
              <span className="inline-flex items-baseline gap-1.5">
                <span>Variables</span>
                {!isVarsLoading && (
                  <span className="font-mono text-[11px] leading-none text-muted-foreground/80 tabular-nums">
                    {unifiedRows.length}
                  </span>
                )}
              </span>
            </TabsTrigger>
            {canShowSecrets && (
              <TabsTrigger
                id="secrets"
                className={TAB_TRIGGER_CLASSES}
                data-testid="variables-tab-secrets"
              >
                <span className="inline-flex items-baseline gap-1.5">
                  <span>Secrets</span>
                  {!secretsLoading && (
                    <span className="font-mono text-[11px] leading-none text-muted-foreground/80 tabular-nums">
                      {unifiedSecretRows.length}
                    </span>
                  )}
                </span>
              </TabsTrigger>
            )}
          </TabsList>
        }
      />

      <div className="min-w-0 pt-6">
        <TabsContent id="variables">
          <div className="space-y-4">
            {/* Unified single-height toolbar */}
            {(unifiedRows.length > 0 || hasActiveEnv) && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1 sm:max-w-64">
                  {unifiedRows.length > 0 && (
                    <SearchInput
                      value={varQuery}
                      onValueChange={setVarQuery}
                      placeholder="Filter variables..."
                      aria-label="Filter variables"
                      className="w-full sm:w-64"
                    />
                  )}
                </div>

                {hasActiveEnv && (
                  <div className="inline-flex items-center gap-1">
                    {scopeFilterOptions.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        data-testid={`variables-scope-${opt.id}`}
                        onClick={() => setScopeFilter(opt.id)}
                        className={cn(
                          "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
                          scopeFilter === opt.id
                            ? "bg-muted text-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <span>{opt.label}</span>
                        {!isVarsLoading && (
                          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                            {opt.count}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {isVarsLoading ? (
              <div className="space-y-2 border-t border-border pt-3">
                {["sk-1", "sk-2", "sk-3"].map((key) => (
                  <Skeleton key={key} className="h-9 w-full rounded-md" />
                ))}
              </div>
            ) : activeScopeRows.length === 0 &&
              !canUseInlineComposer &&
              !inlineBatch ? (
              <div className="border-t border-border">
                <EmptyState
                  title={
                    scopeFilter === "environment"
                      ? `No variables set for ${activeEnvLabel}`
                      : scopeFilter === "project"
                        ? "No project variables"
                        : "No variables"
                  }
                  description={
                    scopeFilter === "environment" && projectOnlyRows.length > 0
                      ? `Inheriting ${projectOnlyRows.length} project ${projectOnlyRows.length === 1 ? "variable" : "variables"}.`
                      : "Add plain environment variables for this project or environment."
                  }
                  action={
                    scopeFilter === "environment" &&
                    projectOnlyRows.length > 0 ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onPress={() => setScopeFilter("all")}
                      >
                        Show all ({unifiedRows.length})
                      </Button>
                    ) : undefined
                  }
                />
              </div>
            ) : filteredVars.length === 0 && varQuery.trim().length > 0 ? (
              <div className="border-t border-border py-10 text-center">
                <p className="text-[13px] font-medium text-foreground">
                  No matching variables
                </p>
                <Button
                  size="xs"
                  variant="outline"
                  className="mt-3"
                  onPress={() => setVarQuery("")}
                >
                  Clear search
                </Button>
              </div>
            ) : (
              <div>
                <div
                  className={cn(
                    "hidden items-center gap-4 px-2 pb-2 text-xs text-muted-foreground md:grid",
                    varGridCols,
                  )}
                >
                  <span>Key</span>
                  <span>Value</span>
                  {scopeFilter === "all" && <span>Scope</span>}
                  <span className="sr-only">Actions</span>
                </div>

                <div className="divide-y divide-border border-y border-border">
                  {filteredVars.map((row) => {
                    const canModify =
                      row.scope === "environment" ? canEnv : canProject;
                    const isRowEditing =
                      inlineEdit?.scope === row.scope &&
                      inlineEdit?.name === row.name;

                    if (isRowEditing && inlineEdit) {
                      return (
                        <form
                          key={`${row.scope}:${row.name}`}
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleSaveInlineEdit();
                          }}
                          className={cn(
                            "grid min-h-11 grid-cols-1 items-center gap-2 bg-surface/65 px-2 py-2 md:gap-4",
                            varGridCols,
                          )}
                        >
                          <span className="truncate font-mono text-xs font-medium text-foreground">
                            {row.name}
                          </span>

                          <input
                            ref={inlineEditValRef}
                            type="text"
                            value={inlineEdit.value}
                            onChange={(e) =>
                              setInlineEdit({
                                ...inlineEdit,
                                value: e.target.value,
                              })
                            }
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                e.preventDefault();
                                setInlineEdit(null);
                              }
                            }}
                            disabled={anyVarBusy}
                            placeholder="value"
                            aria-label={`Value for ${row.name}`}
                            className="h-7 w-full min-w-0 rounded border border-border-strong bg-card px-2 font-mono text-xs text-foreground outline-none focus:border-ring"
                          />

                          {scopeFilter === "all" && (
                            <span className="truncate text-xs text-muted-foreground">
                              {row.scope === "project"
                                ? "All envs"
                                : activeEnvLabel}
                            </span>
                          )}

                          <div className="flex items-center gap-0.5 md:justify-end">
                            <Button
                              type="submit"
                              size="icon-xs"
                              variant="ghost"
                              isDisabled={anyVarBusy}
                              aria-label={`Save ${row.name}`}
                              className="text-foreground hover:bg-muted"
                            >
                              {anyVarBusy ? (
                                <Spinner className="size-3.5" />
                              ) : (
                                <Check className="size-3.5" weight="bold" />
                              )}
                            </Button>
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              isDisabled={anyVarBusy}
                              aria-label="Cancel edit"
                              className="text-muted-foreground hover:text-foreground"
                              onPress={() => setInlineEdit(null)}
                            >
                              <X className="size-3.5" weight="regular" />
                            </Button>
                          </div>
                        </form>
                      );
                    }

                    return (
                      <div
                        key={`${row.scope}:${row.name}`}
                        data-testid={
                          row.scope === "project"
                            ? "project-var-row"
                            : "env-var-row"
                        }
                        data-staged-state={row.stagedState}
                        className={cn(
                          "grid min-h-11 grid-cols-1 items-center gap-2 px-2 py-2 transition-colors md:gap-4",
                          varGridCols,
                          stagedRowClasses(row.stagedState),
                        )}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className={cn(
                              "truncate font-mono text-xs font-medium",
                              row.stagedState === "removing" ||
                                row.overriddenByEnv
                                ? "text-muted-foreground line-through"
                                : "text-foreground",
                            )}
                          >
                            {row.name}
                          </span>
                          {row.overriddenByEnv && (
                            <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground/80">
                              overridden
                            </span>
                          )}
                          {scopeFilter === "environment" &&
                            row.overridesProject && (
                              <span
                                className="shrink-0 font-mono text-[10.5px] text-muted-foreground/80"
                                title={`Overrides project value (${row.projectValue ?? ""})`}
                              >
                                override
                              </span>
                            )}
                          {row.stagedState && (
                            <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
                              {stagedLabel(row.stagedState)}
                            </span>
                          )}
                        </div>

                        <span
                          className={cn(
                            "truncate font-mono text-xs text-muted-foreground",
                            row.stagedState === "removing" && "line-through",
                          )}
                          title={row.value}
                        >
                          {row.value || "—"}
                        </span>

                        {scopeFilter === "all" && (
                          <div
                            className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
                            title={
                              row.overridesProject
                                ? `Overrides project value (${row.projectValue ?? ""})`
                                : undefined
                            }
                          >
                            {row.scope === "project" ? (
                              <>
                                <Globe
                                  weight="regular"
                                  className="size-3.5 shrink-0 opacity-70"
                                />
                                <span className="truncate">All envs</span>
                              </>
                            ) : (
                              <>
                                <Stack
                                  weight="regular"
                                  className="size-3.5 shrink-0 opacity-70"
                                />
                                <span className="truncate">
                                  {activeEnvLabel}
                                  {row.overridesProject ? " · override" : ""}
                                </span>
                              </>
                            )}
                          </div>
                        )}

                        <div className="flex items-center gap-0.5 md:justify-end">
                          <CopyButton
                            value={row.value}
                            title={`Copy ${row.name}`}
                          />
                          {canModify && row.stagedState !== "removing" && (
                            <>
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label={`Edit ${row.name}`}
                                className="text-muted-foreground hover:text-foreground"
                                onPress={() => handleEditRow(row)}
                              >
                                <PencilSimple
                                  className="size-3.5"
                                  weight="regular"
                                />
                              </Button>
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label={`Delete ${row.name}`}
                                className="text-muted-foreground hover:text-destructive"
                                onPress={() =>
                                  onRemoveVariable({
                                    scope: row.scope,
                                    name: row.name,
                                  })
                                }
                              >
                                <Trash className="size-3.5" weight="regular" />
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {/* Inline multi-paste draft rows */}
                  {inlineBatch && inlineBatch.length > 0 && (
                    <>
                      {inlineBatch.map((draft) => (
                        <div
                          key={draft.id}
                          className={cn(
                            "grid min-h-11 grid-cols-1 items-center gap-2 bg-severity-success/[0.06] px-2 py-2 md:gap-4",
                            varGridCols,
                          )}
                        >
                          <input
                            type="text"
                            value={draft.name}
                            onChange={(e) =>
                              setInlineBatch((prev) =>
                                prev
                                  ? prev.map((item) =>
                                      item.id === draft.id
                                        ? { ...item, name: e.target.value }
                                        : item,
                                    )
                                  : prev,
                              )
                            }
                            disabled={anyVarBusy}
                            placeholder="KEY"
                            aria-label="Variable key"
                            className="h-7 w-full min-w-0 bg-transparent font-mono text-xs font-medium text-foreground outline-none placeholder:text-muted-foreground/60"
                          />
                          <input
                            type="text"
                            value={draft.value}
                            onChange={(e) =>
                              setInlineBatch((prev) =>
                                prev
                                  ? prev.map((item) =>
                                      item.id === draft.id
                                        ? { ...item, value: e.target.value }
                                        : item,
                                    )
                                  : prev,
                              )
                            }
                            disabled={anyVarBusy}
                            placeholder="value"
                            aria-label={`Value for ${draft.name}`}
                            className="h-7 w-full min-w-0 bg-transparent font-mono text-xs text-muted-foreground outline-none focus:text-foreground placeholder:text-muted-foreground/60"
                          />
                          {scopeFilter === "all" && (
                            <span className="truncate text-xs text-muted-foreground">
                              {composerScope === "project"
                                ? "All envs"
                                : activeEnvLabel}
                            </span>
                          )}
                          <div className="flex items-center md:justify-end">
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              isDisabled={anyVarBusy}
                              aria-label={`Remove ${draft.name || "entry"}`}
                              className="text-muted-foreground hover:text-destructive"
                              onPress={() =>
                                setInlineBatch((prev) => {
                                  if (!prev) return null;
                                  const next = prev.filter(
                                    (item) => item.id !== draft.id,
                                  );
                                  return next.length > 0 ? next : null;
                                })
                              }
                            >
                              <X className="size-3.5" weight="regular" />
                            </Button>
                          </div>
                        </div>
                      ))}
                      <div className="flex flex-wrap items-center justify-between gap-2 bg-surface/65 px-2 py-2">
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                          <span>
                            {validInlineBatchCount}{" "}
                            {validInlineBatchCount === 1
                              ? "variable"
                              : "variables"}{" "}
                            ready for{" "}
                            <span className="font-medium text-foreground">
                              {composerScope === "project"
                                ? "Project"
                                : "Environment"}
                            </span>
                          </span>
                          {scopeFilter === "all" &&
                            canEnv &&
                            canProject &&
                            hasActiveEnv && (
                              <button
                                type="button"
                                onClick={() =>
                                  setInlineScopeOverride((prev) =>
                                    prev === "environment"
                                      ? "project"
                                      : "environment",
                                  )
                                }
                                className="cursor-pointer text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                              >
                                Switch scope
                              </button>
                            )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            isDisabled={anyVarBusy}
                            onPress={() => setInlineBatch(null)}
                          >
                            Cancel
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            isDisabled={
                              validInlineBatchCount === 0 || anyVarBusy
                            }
                            onPress={() => {
                              void handleSaveInlineBatch();
                            }}
                          >
                            {anyVarBusy && <Spinner className="size-3" />}
                            Add {validInlineBatchCount}
                          </Button>
                        </div>
                      </div>
                    </>
                  )}

                  {/* Integrated bottom inline composer row */}
                  {canUseInlineComposer && !inlineBatch && (
                    <form
                      onSubmit={handleInlineSubmit}
                      className={cn(
                        "grid min-h-11 grid-cols-1 items-center gap-2 bg-surface/35 px-2 py-2 transition-colors focus-within:bg-surface/75 md:gap-4",
                        varGridCols,
                      )}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <Plus
                          weight="regular"
                          className="size-3.5 shrink-0 text-muted-foreground/70"
                        />
                        <input
                          ref={inlineKeyRef}
                          type="text"
                          value={inlineKey}
                          onChange={(e) => setInlineKey(e.target.value)}
                          onPaste={handleInlineKeyPaste}
                          disabled={anyVarBusy}
                          placeholder="KEY"
                          aria-label="New variable key"
                          data-testid={`${composerTestPrefix}-key`}
                          className="h-7 w-full min-w-0 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60"
                        />
                      </div>

                      <input
                        ref={inlineValRef}
                        type="text"
                        value={inlineVal}
                        onChange={(e) => setInlineVal(e.target.value)}
                        disabled={anyVarBusy}
                        placeholder="value"
                        aria-label="New variable value"
                        data-testid={`${composerTestPrefix}-value`}
                        className="h-7 w-full min-w-0 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60"
                      />

                      {scopeFilter === "all" && (
                        <div className="flex items-center">
                          {canEnv && canProject && hasActiveEnv ? (
                            <button
                              type="button"
                              onClick={() =>
                                setInlineScopeOverride((prev) =>
                                  prev === "environment"
                                    ? "project"
                                    : "environment",
                                )
                              }
                              className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
                              title="Click to toggle scope"
                            >
                              {composerScope === "project" ? (
                                <>
                                  <Globe
                                    weight="regular"
                                    className="size-3.5 shrink-0 opacity-70"
                                  />
                                  <span>All envs</span>
                                </>
                              ) : (
                                <>
                                  <Stack
                                    weight="regular"
                                    className="size-3.5 shrink-0 opacity-70"
                                  />
                                  <span>{activeEnvLabel}</span>
                                </>
                              )}
                            </button>
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              {composerScope === "project"
                                ? "All envs"
                                : activeEnvLabel}
                            </span>
                          )}
                        </div>
                      )}

                      <div className="flex items-center md:justify-end">
                        <Button
                          type="submit"
                          size="xs"
                          variant={inlineKey.trim() ? "default" : "ghost"}
                          isDisabled={!inlineKey.trim() || anyVarBusy}
                          data-testid={`${composerTestPrefix}-add`}
                        >
                          {anyVarBusy ? (
                            <Spinner className="size-3" />
                          ) : inlineExists ? (
                            "Update"
                          ) : (
                            "Add"
                          )}
                        </Button>
                      </div>
                    </form>
                  )}
                </div>
              </div>
            )}
          </div>
        </TabsContent>

        {canShowSecrets && (
          <TabsContent id="secrets">
            <div className="space-y-4">
              {(unifiedSecretRows.length > 0 ||
                secretScopeFilterOptions.length > 1) && (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 flex-1 sm:max-w-64">
                    {unifiedSecretRows.length > 0 && (
                      <SearchInput
                        value={secretQuery}
                        onValueChange={setSecretQuery}
                        placeholder="Filter secrets..."
                        aria-label="Filter secrets"
                        className="w-full sm:w-64"
                      />
                    )}
                  </div>

                  {secretScopeFilterOptions.length > 1 && (
                    <div className="inline-flex items-center gap-1">
                      {secretScopeFilterOptions.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          data-testid={`secrets-scope-${opt.id}`}
                          onClick={() => setSecretScopeFilter(opt.id)}
                          className={cn(
                            "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
                            secretScopeFilter === opt.id
                              ? "bg-muted text-foreground"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <span>{opt.label}</span>
                          {!secretsLoading && (
                            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                              {opt.count}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {secretsLoading ? (
                <div className="space-y-2 border-t border-border pt-3">
                  {["sk-1", "sk-2", "sk-3"].map((key) => (
                    <Skeleton key={key} className="h-9 w-full rounded-md" />
                  ))}
                </div>
              ) : secretsError ? (
                <ErrorState
                  title="Unable to load secrets"
                  error={secretsError}
                  onRetry={onRetrySecrets}
                />
              ) : activeScopeSecretRows.length === 0 &&
                !canUseSecretComposer &&
                !inlineSecBatch ? (
                <div className="border-t border-border">
                  <EmptyState
                    icon={<LockKey weight="regular" />}
                    title={
                      secretScopeFilter === "project"
                        ? "No project secrets"
                        : `No secrets in ${activeEnvLabel}`
                    }
                    description="Write-only keys encrypted in the browser and bound per component."
                  />
                </div>
              ) : filteredSecrets.length === 0 &&
                secretQuery.trim().length > 0 ? (
                <div className="border-t border-border py-10 text-center">
                  <p className="text-[13px] font-medium text-foreground">
                    No matches for &ldquo;{secretQuery.trim()}&rdquo;
                  </p>
                  <Button
                    size="xs"
                    variant="outline"
                    className="mt-3"
                    onPress={() => setSecretQuery("")}
                  >
                    Clear
                  </Button>
                </div>
              ) : (
                <div>
                  <div
                    className={cn(
                      "hidden items-center gap-4 px-2 pb-2 text-xs text-muted-foreground md:grid",
                      secretGridCols,
                    )}
                  >
                    <span>Key</span>
                    <span>Value</span>
                    {showSecretScopeCol && (
                      <span>
                        {secretScopeFilter === "shared" ? "Store" : "Scope"}
                      </span>
                    )}
                    <span className="sr-only">Actions</span>
                  </div>
                  <div className="divide-y divide-border border-y border-border">
                    {filteredSecrets.map((row) => {
                      const rowId = `${row.scope}:${row.store ?? ""}:${row.key}`;
                      const isEditing =
                        inlineSecEdit !== null &&
                        inlineSecEdit.key === row.key &&
                        (inlineSecEdit.scope === row.scope ||
                          (inlineSecEdit.mode === "override" &&
                            (row.scope === "project" ||
                              row.scope === "store")));
                      const canEditRow =
                        row.scope !== "store" &&
                        (row.scope === "project"
                          ? canManageProjectSecrets
                          : canManageEnvSecrets) &&
                        row.stagedOp !== "delete";
                      const canOverrideRow =
                        ((row.scope === "project" &&
                          secretScopeFilter === "all") ||
                          (row.scope === "store" && !row.overriddenByEnv)) &&
                        hasActiveEnv &&
                        canManageEnvSecrets;

                      return (
                        <div
                          key={rowId}
                          data-testid={`${row.scope === "project" ? "project" : row.scope === "store" ? "shared" : "env"}-secret-row`}
                          data-secret-key={row.key}
                          data-staged-op={row.stagedOp}
                          className={cn(
                            "grid min-h-11 grid-cols-1 items-center gap-2 px-2 py-2 transition-colors md:gap-4",
                            secretGridCols,
                            stagedRowClasses(row.stagedOp),
                          )}
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={cn(
                                "truncate font-mono text-xs font-medium text-foreground",
                                row.stagedOp === "delete" && "line-through",
                              )}
                            >
                              {row.key}
                            </span>
                            {row.stagedOp && (
                              <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
                                {stagedLabel(row.stagedOp)}
                              </span>
                            )}
                            {row.overridesProject && (
                              <span className="shrink-0 text-[11px] text-muted-foreground">
                                overrides project
                              </span>
                            )}
                            {!row.overridesProject && row.overridesStore && (
                              <span className="shrink-0 text-[11px] text-muted-foreground">
                                overrides {row.overridesStore}
                              </span>
                            )}
                            {row.overriddenByEnv && (
                              <span className="shrink-0 text-[11px] text-muted-foreground">
                                overridden in {activeEnvLabel}
                              </span>
                            )}
                            {row.overriddenByProject && (
                              <span className="shrink-0 text-[11px] text-muted-foreground">
                                overridden in project
                              </span>
                            )}
                            {row.ambiguousStores &&
                              row.ambiguousStores.length > 1 &&
                              !row.overriddenByEnv &&
                              !row.overriddenByProject && (
                                <span className="shrink-0 text-[11px] text-severity-warning-text">
                                  in {row.ambiguousStores.join(" & ")}
                                </span>
                              )}
                          </div>

                          <div className="min-w-0">
                            {isEditing && inlineSecEdit ? (
                              <div className="relative flex items-center">
                                <input
                                  ref={inlineSecEditValRef}
                                  type={
                                    inlineSecEdit.showValue
                                      ? "text"
                                      : "password"
                                  }
                                  value={inlineSecEdit.value}
                                  onChange={(e) =>
                                    setInlineSecEdit({
                                      ...inlineSecEdit,
                                      value: e.target.value,
                                    })
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      void handleSaveInlineSecretEdit();
                                    } else if (e.key === "Escape") {
                                      setInlineSecEdit(null);
                                    }
                                  }}
                                  disabled={secretBusy}
                                  placeholder={
                                    inlineSecEdit.mode === "override"
                                      ? `Override value for ${activeEnvLabel}`
                                      : "New secret value"
                                  }
                                  aria-label={`Value for ${row.key}`}
                                  className="h-7 w-full min-w-0 rounded border border-border-strong bg-card pr-7 pl-2 font-mono text-xs text-foreground outline-none focus:border-ring"
                                />
                                <button
                                  type="button"
                                  onClick={() =>
                                    setInlineSecEdit({
                                      ...inlineSecEdit,
                                      showValue: !inlineSecEdit.showValue,
                                    })
                                  }
                                  aria-label={
                                    inlineSecEdit.showValue
                                      ? "Hide value"
                                      : "Show value"
                                  }
                                  className="absolute right-1.5 cursor-pointer text-muted-foreground hover:text-foreground"
                                >
                                  {inlineSecEdit.showValue ? (
                                    <EyeSlash
                                      className="size-3.5"
                                      weight="regular"
                                    />
                                  ) : (
                                    <Eye
                                      className="size-3.5"
                                      weight="regular"
                                    />
                                  )}
                                </button>
                              </div>
                            ) : (
                              <span className="font-mono text-xs text-muted-foreground select-none">
                                ••••••••
                              </span>
                            )}
                          </div>

                          {showSecretScopeCol && (
                            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                              {row.scope === "store" ? (
                                <>
                                  <LockKey
                                    weight="regular"
                                    className="size-3.5 shrink-0 opacity-70"
                                  />
                                  <span className="truncate font-mono text-[11px]">
                                    {row.ambiguousStores &&
                                    row.ambiguousStores.length > 1
                                      ? row.ambiguousStores.join(", ")
                                      : row.store}
                                  </span>
                                </>
                              ) : row.scope === "project" ? (
                                <>
                                  <Globe
                                    weight="regular"
                                    className="size-3.5 shrink-0 opacity-70"
                                  />
                                  <span>All envs</span>
                                </>
                              ) : (
                                <>
                                  <Stack
                                    weight="regular"
                                    className="size-3.5 shrink-0 opacity-70"
                                  />
                                  <span className="truncate">
                                    {activeEnvLabel}
                                  </span>
                                </>
                              )}
                            </div>
                          )}

                          <div className="flex items-center gap-0.5 md:justify-end">
                            {isEditing ? (
                              <>
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  isDisabled={
                                    !inlineSecEdit?.value || secretBusy
                                  }
                                  aria-label={`Save ${row.key}`}
                                  className="text-foreground hover:bg-muted"
                                  onPress={() => {
                                    void handleSaveInlineSecretEdit();
                                  }}
                                >
                                  {secretBusy ? (
                                    <Spinner className="size-3.5" />
                                  ) : (
                                    <Check className="size-3.5" weight="bold" />
                                  )}
                                </Button>
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  isDisabled={secretBusy}
                                  aria-label="Cancel edit"
                                  className="text-muted-foreground hover:text-foreground"
                                  onPress={() => setInlineSecEdit(null)}
                                >
                                  <X className="size-3.5" weight="regular" />
                                </Button>
                              </>
                            ) : (
                              <>
                                <CopyButton
                                  value={row.key}
                                  title={`Copy ${row.key}`}
                                />
                                {canOverrideRow && (
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                                    onPress={() =>
                                      setInlineSecEdit({
                                        scope: "environment",
                                        key: row.key,
                                        value: "",
                                        showValue: false,
                                        mode: "override",
                                      })
                                    }
                                  >
                                    Override
                                  </Button>
                                )}
                                {canEditRow &&
                                  !canOverrideRow &&
                                  row.scope !== "store" && (
                                    <Button
                                      size="icon-xs"
                                      variant="ghost"
                                      aria-label={`Rotate ${row.key}`}
                                      className="text-muted-foreground hover:text-foreground"
                                      onPress={() =>
                                        setInlineSecEdit({
                                          scope:
                                            row.scope === "project"
                                              ? "project"
                                              : "environment",
                                          key: row.key,
                                          value: "",
                                          showValue: false,
                                          mode: "rotate",
                                        })
                                      }
                                    >
                                      <PencilSimple
                                        className="size-3.5"
                                        weight="regular"
                                      />
                                    </Button>
                                  )}
                                {canEditRow && row.scope !== "store" && (
                                  <Button
                                    size="icon-xs"
                                    variant="ghost"
                                    aria-label={
                                      row.overridesProject
                                        ? `Revert ${row.key} to project`
                                        : `Delete ${row.key}`
                                    }
                                    className="text-muted-foreground hover:text-destructive"
                                    onPress={() =>
                                      onRemoveSecret({
                                        scope:
                                          row.scope === "project"
                                            ? "project"
                                            : "environment",
                                        key: row.key,
                                      })
                                    }
                                  >
                                    <Trash
                                      className="size-3.5"
                                      weight="regular"
                                    />
                                  </Button>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}

                    {/* Multi-line paste inline preview drafts */}
                    {inlineSecBatch && (
                      <div className="divide-y divide-border/60 bg-severity-success/[0.06]">
                        {inlineSecBatch.map((entry) => (
                          <div
                            key={entry.id}
                            className={cn(
                              "grid min-h-10 grid-cols-1 items-center gap-2 px-2 py-1.5 md:gap-4",
                              secretGridCols,
                            )}
                          >
                            <input
                              type="text"
                              value={entry.key}
                              onChange={(e) =>
                                setInlineSecBatch((prev) =>
                                  prev
                                    ? prev.map((item) =>
                                        item.id === entry.id
                                          ? { ...item, key: e.target.value }
                                          : item,
                                      )
                                    : null,
                                )
                              }
                              disabled={secretBusy}
                              placeholder="KEY"
                              className="h-7 w-full min-w-0 bg-transparent font-mono text-xs text-foreground outline-none"
                            />
                            <span className="font-mono text-xs text-muted-foreground select-none">
                              ••••••••
                            </span>
                            {secretScopeFilter === "all" && (
                              <span className="text-xs text-muted-foreground">
                                {secretComposerScope === "project"
                                  ? "All envs"
                                  : activeEnvLabel}
                              </span>
                            )}
                            <div className="flex items-center md:justify-end">
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                aria-label={`Remove ${entry.key}`}
                                className="text-muted-foreground hover:text-destructive"
                                onPress={() =>
                                  setInlineSecBatch((prev) => {
                                    if (!prev) return null;
                                    const next = prev.filter(
                                      (i) => i.id !== entry.id,
                                    );
                                    return next.length > 0 ? next : null;
                                  })
                                }
                              >
                                <X className="size-3.5" weight="regular" />
                              </Button>
                            </div>
                          </div>
                        ))}
                        <div className="flex items-center justify-end gap-2 bg-surface/50 px-2 py-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            isDisabled={secretBusy}
                            onPress={() => setInlineSecBatch(null)}
                          >
                            Cancel
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            isDisabled={
                              validInlineSecBatchCount === 0 || secretBusy
                            }
                            onPress={() => {
                              void submitInlineSecretBatch();
                            }}
                          >
                            {secretBusy ? (
                              <Spinner className="size-3" />
                            ) : (
                              `Add ${validInlineSecBatchCount}`
                            )}
                          </Button>
                        </div>
                      </div>
                    )}

                    {/* Integrated bottom inline flat secret composer */}
                    {canUseSecretComposer && !inlineSecBatch && (
                      <form
                        onSubmit={handleInlineSecretSubmit}
                        className={cn(
                          "grid min-h-11 grid-cols-1 items-center gap-2 bg-surface/35 px-2 py-2 transition-colors focus-within:bg-surface/75 md:gap-4",
                          secretGridCols,
                        )}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <Plus
                            weight="regular"
                            className="size-3.5 shrink-0 text-muted-foreground/70"
                          />
                          <input
                            ref={inlineSecKeyRef}
                            type="text"
                            value={inlineSecKey}
                            onChange={(e) => setInlineSecKey(e.target.value)}
                            onPaste={handleInlineSecretKeyPaste}
                            disabled={secretBusy}
                            placeholder="NEW_SECRET"
                            aria-label="New secret key"
                            data-testid={`${secretComposerTestPrefix}-key`}
                            className="h-7 w-full min-w-0 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60"
                          />
                        </div>

                        <div className="relative flex items-center">
                          <input
                            ref={inlineSecValRef}
                            type={showInlineSecVal ? "text" : "password"}
                            value={inlineSecVal}
                            onChange={(e) => setInlineSecVal(e.target.value)}
                            disabled={secretBusy}
                            placeholder="Value"
                            aria-label="New secret value"
                            data-testid={`${secretComposerTestPrefix}-value`}
                            className="h-7 w-full min-w-0 bg-transparent pr-6 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60"
                          />
                          <button
                            type="button"
                            onClick={() => setShowInlineSecVal((v) => !v)}
                            aria-label={
                              showInlineSecVal
                                ? "Hide secret value"
                                : "Show secret value"
                            }
                            className="absolute right-0.5 cursor-pointer text-muted-foreground hover:text-foreground"
                          >
                            {showInlineSecVal ? (
                              <EyeSlash className="size-3.5" weight="regular" />
                            ) : (
                              <Eye className="size-3.5" weight="regular" />
                            )}
                          </button>
                        </div>

                        {secretScopeFilter === "all" && (
                          <div className="flex items-center">
                            {canManageProjectSecrets &&
                            hasActiveEnv &&
                            canManageEnvSecrets ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setInlineSecScopeOverride((prev) =>
                                    prev === "environment"
                                      ? "project"
                                      : "environment",
                                  )
                                }
                                title="Switch target scope"
                                className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded px-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                              >
                                {secretComposerScope === "project" ? (
                                  <>
                                    <Globe
                                      weight="regular"
                                      className="size-3.5 shrink-0 opacity-70"
                                    />
                                    <span>All envs</span>
                                  </>
                                ) : (
                                  <>
                                    <Stack
                                      weight="regular"
                                      className="size-3.5 shrink-0 opacity-70"
                                    />
                                    <span>{activeEnvLabel}</span>
                                  </>
                                )}
                              </button>
                            ) : (
                              <span className="text-xs text-muted-foreground">
                                {secretComposerScope === "project"
                                  ? "All envs"
                                  : activeEnvLabel}
                              </span>
                            )}
                          </div>
                        )}

                        <div className="flex items-center md:justify-end">
                          <Button
                            type="submit"
                            size="xs"
                            variant={
                              inlineSecKey.trim() && inlineSecVal
                                ? "default"
                                : "ghost"
                            }
                            isDisabled={
                              !inlineSecKey.trim() ||
                              !inlineSecVal ||
                              secretBusy
                            }
                            data-testid={`${secretComposerTestPrefix}-save`}
                          >
                            {secretBusy ? (
                              <Spinner className="size-3" />
                            ) : inlineSecExists ? (
                              "Rotate"
                            ) : (
                              "Add"
                            )}
                          </Button>
                        </div>
                      </form>
                    )}
                  </div>
                </div>
              )}
            </div>
          </TabsContent>
        )}
      </div>
    </Tabs>
  );
}
