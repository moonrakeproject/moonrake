import { useAction, useCanAction, useComponent } from "@moonrake/plugin/react";
import {
  ActionButton,
  Button,
  CodeEditor,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  Input,
  JsonViewer,
  MetricCard,
  SplitPane,
  StatusBadge,
  type StatusTone,
} from "@moonrake/ui";
import { useEffect, useState } from "react";

interface ScannedKeyRow {
  readonly key: string;
  readonly type: string;
  readonly ttl: number;
}

interface ScanKeysResult {
  readonly cursor: string;
  readonly keys: readonly ScannedKeyRow[];
}

interface KeyDetailResult {
  readonly key: string;
  readonly exists: boolean;
  readonly type: string;
  readonly ttl: number;
  readonly value: unknown;
}

interface ValkeyStatsResult {
  readonly pong: string;
  readonly dbSize: number;
  readonly version: string;
  readonly uptimeSeconds: number;
  readonly connectedClients: number;
  readonly usedMemoryHuman: string;
  readonly maxmemoryHuman: string;
  readonly keyspaceHits: number;
  readonly keyspaceMisses: number;
}

type EditableKeyType = "string" | "hash" | "list" | "set" | "zset";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === "string" ? val : "";
}

function readNumber(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

function isEditableKeyType(value: string): value is EditableKeyType {
  return (
    value === "string" ||
    value === "hash" ||
    value === "list" ||
    value === "set" ||
    value === "zset"
  );
}

function parseScanResult(raw: unknown): ScanKeysResult {
  if (!isRecord(raw)) {
    return { cursor: "0", keys: [] };
  }
  const keys: ScannedKeyRow[] = [];
  if (Array.isArray(raw["keys"])) {
    for (const item of raw["keys"]) {
      if (!isRecord(item)) {
        continue;
      }
      keys.push({
        key: readString(item, "key"),
        type: readString(item, "type") || "string",
        ttl: readNumber(item, "ttl"),
      });
    }
  }
  return {
    cursor: readString(raw, "cursor") || "0",
    keys,
  };
}

function parseKeyDetail(raw: unknown): KeyDetailResult {
  if (!isRecord(raw)) {
    return { key: "", exists: false, type: "none", ttl: -2, value: null };
  }
  return {
    key: readString(raw, "key"),
    exists: raw["exists"] === true,
    type: readString(raw, "type") || "none",
    ttl: readNumber(raw, "ttl"),
    value: raw["value"],
  };
}

function parseStats(raw: unknown): ValkeyStatsResult {
  if (!isRecord(raw)) {
    return {
      pong: "",
      dbSize: 0,
      version: "unknown",
      uptimeSeconds: 0,
      connectedClients: 0,
      usedMemoryHuman: "0B",
      maxmemoryHuman: "unlimited",
      keyspaceHits: 0,
      keyspaceMisses: 0,
    };
  }
  return {
    pong: readString(raw, "pong"),
    dbSize: readNumber(raw, "dbSize"),
    version: readString(raw, "version") || "unknown",
    uptimeSeconds: readNumber(raw, "uptimeSeconds"),
    connectedClients: readNumber(raw, "connectedClients"),
    usedMemoryHuman: readString(raw, "usedMemoryHuman") || "0B",
    maxmemoryHuman: readString(raw, "maxmemoryHuman") || "unlimited",
    keyspaceHits: readNumber(raw, "keyspaceHits"),
    keyspaceMisses: readNumber(raw, "keyspaceMisses"),
  };
}

function formatTtl(ttl: number): string {
  if (ttl < 0) {
    return "No expiry";
  }
  if (ttl < 60) {
    return `${ttl}s`;
  }
  if (ttl < 3600) {
    return `${Math.floor(ttl / 60)}m ${ttl % 60}s`;
  }
  return `${Math.floor(ttl / 3600)}h ${Math.floor((ttl % 3600) / 60)}m`;
}

function typeTone(keyType: string): StatusTone {
  switch (keyType) {
    case "string":
      return "info";
    case "hash":
      return "success";
    case "list":
    case "set":
    case "zset":
      return "warning";
    case "stream":
      return "neutral";
    default:
      return "neutral";
  }
}

function tryParseJson(
  text: string,
): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function serializeForEditor(detail: KeyDetailResult): string {
  if (detail.type === "string" && typeof detail.value === "string") {
    return detail.value;
  }
  try {
    return JSON.stringify(detail.value, null, 2) ?? "";
  } catch {
    return String(detail.value ?? "");
  }
}

const EDITABLE_KEY_TYPES: readonly EditableKeyType[] = [
  "string",
  "hash",
  "list",
  "set",
  "zset",
];

const keyColumns: readonly DataTableColumn<ScannedKeyRow>[] = [
  {
    id: "key",
    header: "Key",
    accessor: (row) => row.key,
    sortable: true,
    cell: (row) => <span className="font-mono text-xs">{row.key}</span>,
  },
  {
    id: "type",
    header: "Type",
    accessor: (row) => row.type,
    sortable: true,
    cell: (row) => (
      <StatusBadge size="sm" tone={typeTone(row.type)}>
        {row.type}
      </StatusBadge>
    ),
  },
  {
    id: "ttl",
    header: "TTL",
    accessor: (row) => row.ttl,
    sortable: true,
    align: "right",
    cell: (row) => (
      <span className="font-mono text-xs text-muted-foreground tabular-nums">
        {formatTtl(row.ttl)}
      </span>
    ),
  },
];

export default function KeysPanel() {
  const { component } = useComponent();
  const canSet = useCanAction("set-key");
  const canDelete = useCanAction("delete-key");

  const statsAction = useAction<Record<string, never>, ValkeyStatsResult>(
    "stats",
    { parse: parseStats },
  );
  const scanAction = useAction<
    { pattern?: string; cursor?: string; count?: number },
    ScanKeysResult
  >("scan-keys", { parse: parseScanResult });
  const getKeyAction = useAction<{ key: string }, KeyDetailResult>("get-key", {
    parse: parseKeyDetail,
  });
  const setKeyAction = useAction<{
    key: string;
    type: EditableKeyType;
    value: unknown;
    ttlSeconds?: number;
  }>("set-key");
  const deleteKeyAction = useAction<{ keys: string[] }>("delete-key");

  const [pattern, setPattern] = useState("*");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editorValue, setEditorValue] = useState("");
  const [editorTtl, setEditorTtl] = useState("");
  const [editorError, setEditorError] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyType, setNewKeyType] = useState<EditableKeyType>("string");
  const [newKeyValue, setNewKeyValue] = useState("");
  const [newKeyTtl, setNewKeyTtl] = useState("");

  const runStats = statsAction.run;
  const runScan = scanAction.run;

  useEffect(() => {
    void runStats({}).catch(() => {});
    void runScan({ pattern: "*", cursor: "0", count: 50 }).catch(() => {});
  }, [runStats, runScan]);

  useEffect(() => {
    if (getKeyAction.data) {
      setEditorValue(serializeForEditor(getKeyAction.data));
      setEditorTtl(
        getKeyAction.data.ttl > 0 ? String(getKeyAction.data.ttl) : "",
      );
      setEditorError(null);
    }
  }, [getKeyAction.data]);

  const handleSelectKey = (row: ScannedKeyRow) => {
    setCreating(false);
    setSelectedKey(row.key);
    void getKeyAction.run({ key: row.key }).catch(() => {});
  };

  const handleSaveExisting = async () => {
    const detail = getKeyAction.data;
    if (!detail || !isEditableKeyType(detail.type)) {
      return;
    }
    setEditorError(null);
    let payloadValue: unknown = editorValue;
    if (detail.type !== "string") {
      const parsed = tryParseJson(editorValue);
      if (!parsed.ok) {
        setEditorError(`Value for type "${detail.type}" must be valid JSON.`);
        return;
      }
      payloadValue = parsed.value;
    }
    const parsedTtl = Number.parseInt(editorTtl, 10);
    const ttlSeconds =
      editorTtl.trim().length > 0 &&
      Number.isInteger(parsedTtl) &&
      parsedTtl > 0
        ? parsedTtl
        : undefined;

    await setKeyAction.run({
      key: detail.key,
      type: detail.type,
      value: payloadValue,
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    });
    await Promise.all([
      getKeyAction.run({ key: detail.key }),
      scanAction.run({ pattern, cursor: "0", count: 50 }),
    ]);
  };

  const handleCreateKey = async () => {
    const trimmedName = newKeyName.trim();
    if (trimmedName.length === 0) {
      setEditorError("Key name is required.");
      return;
    }
    setEditorError(null);
    let payloadValue: unknown = newKeyValue;
    if (newKeyType !== "string") {
      const parsed = tryParseJson(newKeyValue);
      if (!parsed.ok) {
        setEditorError(`Value for type "${newKeyType}" must be valid JSON.`);
        return;
      }
      payloadValue = parsed.value;
    }
    const parsedTtl = Number.parseInt(newKeyTtl, 10);
    const ttlSeconds =
      newKeyTtl.trim().length > 0 &&
      Number.isInteger(parsedTtl) &&
      parsedTtl > 0
        ? parsedTtl
        : undefined;

    await setKeyAction.run({
      key: trimmedName,
      type: newKeyType,
      value: payloadValue,
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    });
    setCreating(false);
    setSelectedKey(trimmedName);
    setNewKeyName("");
    setNewKeyValue("");
    setNewKeyTtl("");
    await Promise.all([
      scanAction.run({ pattern, cursor: "0", count: 50 }),
      getKeyAction.run({ key: trimmedName }),
      statsAction.run({}),
    ]);
  };

  const detail = getKeyAction.data;
  const stats = statsAction.data;
  const parsedJsonForString: { ok: true; value: unknown } | { ok: false } =
    detail?.type === "string" && typeof detail.value === "string"
      ? tryParseJson(detail.value)
      : { ok: false };

  const leftPane = (
    <div className="flex h-full flex-col gap-2 pr-2">
      <div className="flex items-center gap-2">
        <Input
          value={pattern}
          onChange={(e) => setPattern(e.target.value)}
          placeholder="Key glob pattern (e.g. session:*)"
          aria-label="Key pattern"
          className="flex-1"
        />
        <Button
          size="sm"
          variant="outline"
          isDisabled={scanAction.isLoading}
          onPress={() => {
            void scanAction
              .run({ pattern: pattern || "*", cursor: "0", count: 50 })
              .catch(() => {});
          }}
        >
          Scan
        </Button>
      </div>

      {scanAction.error && (
        <ErrorState
          compact
          title="Scan failed"
          error={scanAction.error}
          onRetry={() => {
            void scanAction
              .run({ pattern: pattern || "*", cursor: "0", count: 50 })
              .catch(() => {});
          }}
        />
      )}

      <DataTable
        data={scanAction.data?.keys ?? []}
        columns={keyColumns}
        getRowId={(row) => row.key}
        onRowClick={handleSelectKey}
        isLoading={scanAction.isLoading && !scanAction.data}
        compact
        stickyHeader
        className="min-h-0 flex-1"
        emptyState={
          <EmptyState
            compact
            title="No keys found"
            description="Adjust the glob pattern or create a new key."
          />
        }
        toolbar={
          scanAction.data && scanAction.data.cursor !== "0" ? (
            <Button
              size="sm"
              variant="outline"
              onPress={() => {
                void scanAction
                  .run({
                    pattern: pattern || "*",
                    cursor: scanAction.data?.cursor ?? "0",
                    count: 50,
                  })
                  .catch(() => {});
              }}
            >
              Next Cursor ({scanAction.data.cursor})
            </Button>
          ) : undefined
        }
      />
    </div>
  );

  const rightPane = (
    <div className="flex h-full flex-col gap-3 pl-3">
      {creating ? (
        <div className="space-y-3 rounded-lg border border-border bg-card p-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-foreground">New Key</h3>
            <Button
              size="sm"
              variant="outline"
              onPress={() => {
                setCreating(false);
                setEditorError(null);
              }}
            >
              Cancel
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <Input
              value={newKeyName}
              onChange={(e) => setNewKeyName(e.target.value)}
              placeholder="key:name"
              aria-label="New key name"
              className="sm:col-span-2"
            />
            <Input
              type="number"
              min={1}
              value={newKeyTtl}
              onChange={(e) => setNewKeyTtl(e.target.value)}
              placeholder="TTL (sec)"
              aria-label="TTL in seconds"
            />
          </div>
          <div className="flex flex-wrap gap-1.5">
            {EDITABLE_KEY_TYPES.map((t) => (
              <Button
                key={t}
                size="sm"
                variant={newKeyType === t ? "default" : "outline"}
                onPress={() => setNewKeyType(t)}
              >
                {t}
              </Button>
            ))}
          </div>
          <CodeEditor
            value={newKeyValue}
            onChange={setNewKeyValue}
            language={newKeyType === "string" ? "text" : "json"}
            minHeight="180px"
            placeholder={
              newKeyType === "string"
                ? "Enter string value..."
                : newKeyType === "hash"
                  ? '{"field": "value"}'
                  : newKeyType === "zset"
                    ? '[{"member": "alice", "score": 10}]'
                    : '["item-1", "item-2"]'
            }
          />
          {editorError && (
            <ErrorState compact title="Invalid input" message={editorError} />
          )}
          <div className="flex justify-end">
            <ActionButton
              size="sm"
              isLoading={setKeyAction.isLoading}
              loadingLabel="Saving..."
              onAction={handleCreateKey}
            >
              Create Key
            </ActionButton>
          </div>
        </div>
      ) : !selectedKey ? (
        <EmptyState
          title="Select a key"
          description="Click any key in the table to inspect its value, TTL, and structure."
        />
      ) : getKeyAction.error ? (
        <ErrorState
          title="Failed to load key"
          error={getKeyAction.error}
          onRetry={() => {
            void getKeyAction.run({ key: selectedKey }).catch(() => {});
          }}
        />
      ) : !detail || !detail.exists ? (
        <EmptyState
          title="Key not found"
          description={`"${selectedKey}" may have expired or been deleted.`}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-3">
            <div className="min-w-0 space-y-1">
              <div className="truncate font-mono text-sm font-semibold text-foreground">
                {detail.key}
              </div>
              <div className="flex items-center gap-2">
                <StatusBadge size="sm" tone={typeTone(detail.type)}>
                  {detail.type}
                </StatusBadge>
                <StatusBadge size="sm" tone="neutral">
                  TTL: {formatTtl(detail.ttl)}
                </StatusBadge>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onPress={() => {
                  void getKeyAction.run({ key: detail.key }).catch(() => {});
                }}
              >
                Reload
              </Button>
              {canDelete && (
                <ActionButton
                  size="sm"
                  variant="destructive"
                  isLoading={deleteKeyAction.isLoading}
                  loadingLabel="Deleting..."
                  confirm={{
                    title: `Delete "${detail.key}"?`,
                    description: "This key will be permanently removed.",
                    confirmLabel: "Delete Key",
                  }}
                  onAction={async () => {
                    await deleteKeyAction.run({ keys: [detail.key] });
                    setSelectedKey(null);
                    getKeyAction.reset();
                    await Promise.all([
                      scanAction.run({
                        pattern: pattern || "*",
                        cursor: "0",
                        count: 50,
                      }),
                      statsAction.run({}),
                    ]);
                  }}
                >
                  Delete
                </ActionButton>
              )}
            </div>
          </div>

          {(detail.type !== "string" || parsedJsonForString.ok) && (
            <JsonViewer
              value={
                detail.type === "string" && parsedJsonForString.ok
                  ? parsedJsonForString.value
                  : detail.value
              }
              rootName={detail.key}
              searchable
              copyable
              className="max-h-56"
            />
          )}

          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <CodeEditor
              value={editorValue}
              onChange={setEditorValue}
              readOnly={!canSet || !isEditableKeyType(detail.type)}
              language={detail.type === "string" ? "text" : "json"}
              minHeight="160px"
              className="flex-1"
            />

            {(editorError || setKeyAction.error || deleteKeyAction.error) && (
              <ErrorState
                compact
                title="Operation failed"
                message={editorError ?? undefined}
                error={setKeyAction.error ?? deleteKeyAction.error}
              />
            )}

            {canSet && isEditableKeyType(detail.type) && (
              <div className="flex items-center justify-between gap-2">
                <Input
                  type="number"
                  min={1}
                  value={editorTtl}
                  onChange={(e) => setEditorTtl(e.target.value)}
                  placeholder="TTL seconds (optional)"
                  aria-label="Key TTL seconds"
                  className="w-48"
                />
                <ActionButton
                  size="sm"
                  isLoading={setKeyAction.isLoading}
                  loadingLabel="Saving..."
                  onAction={handleSaveExisting}
                >
                  Save Value
                </ActionButton>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-[540px] flex-col gap-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-semibold text-foreground">
            {component.name}
          </h2>
          <StatusBadge
            tone={stats?.pong === "PONG" ? "success" : "neutral"}
            dot
          >
            {stats?.pong === "PONG" ? `Valkey ${stats.version}` : "Connecting"}
          </StatusBadge>
        </div>

        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onPress={() => {
              void statsAction.run({}).catch(() => {});
              void scanAction
                .run({ pattern: pattern || "*", cursor: "0", count: 50 })
                .catch(() => {});
            }}
          >
            Refresh
          </Button>
          {canSet && (
            <Button
              size="sm"
              onPress={() => {
                setCreating(true);
                setEditorError(null);
              }}
            >
              New Key
            </Button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <MetricCard label="Keys" value={stats ? stats.dbSize : "—"} />
        <MetricCard
          label="Memory"
          value={stats ? stats.usedMemoryHuman : "—"}
          description={stats ? `max ${stats.maxmemoryHuman}` : undefined}
        />
        <MetricCard
          label="Clients"
          value={stats ? stats.connectedClients : "—"}
        />
        <MetricCard
          label="Hit Rate"
          value={
            stats && stats.keyspaceHits + stats.keyspaceMisses > 0
              ? `${Math.round(
                  (stats.keyspaceHits /
                    (stats.keyspaceHits + stats.keyspaceMisses)) *
                    100,
                )}%`
              : "—"
          }
          description={
            stats
              ? `${stats.keyspaceHits} hits / ${stats.keyspaceMisses} misses`
              : undefined
          }
        />
      </div>

      <div className="min-h-[380px] flex-1">
        <SplitPane
          direction="horizontal"
          defaultSize={45}
          minSize={25}
          maxSize={70}
          first={leftPane}
          second={rightPane}
        />
      </div>
    </div>
  );
}
