import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  SearchIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../lib/utils";
import { ScrollArea } from "./scroll-area";

export interface JsonViewerProps {
  value: unknown;
  rootName?: string;
  defaultExpandedDepth?: number;
  searchable?: boolean;
  copyable?: boolean;
  onCopyError?: (error: unknown) => void;
  className?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isExpandable(value: unknown): boolean {
  return Array.isArray(value) || isPlainRecord(value);
}

function getEntries(value: unknown): ReadonlyArray<readonly [string, unknown]> {
  if (Array.isArray(value)) {
    return value.map((item, idx): readonly [string, unknown] => [
      String(idx),
      item,
    ]);
  }
  if (isPlainRecord(value)) {
    return Object.entries(value);
  }
  return [];
}

function matchesSearch(
  key: string | undefined,
  value: unknown,
  query: string,
): boolean {
  if (!query) return true;
  if (key && key.toLowerCase().includes(query)) return true;
  if (value === null) return "null".includes(query);
  if (value === undefined) return "undefined".includes(query);
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value).toLowerCase().includes(query);
  }
  if (Array.isArray(value)) {
    return value.some((item, idx) =>
      matchesSearch(String(idx), item, query),
    );
  }
  if (isPlainRecord(value)) {
    return Object.entries(value).some(([k, v]) =>
      matchesSearch(k, v, query),
    );
  }
  return false;
}

function formatJsonSafe(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

interface JsonNodeProps {
  label?: string;
  value: unknown;
  depth: number;
  defaultExpandedDepth: number;
  expandGeneration: number;
  expandAllState: boolean | null;
  searchQuery: string;
}

function JsonPrimitive({ value }: { value: unknown }) {
  if (value === null) {
    return <span className="text-[var(--syntax-dim)] italic">null</span>;
  }
  if (value === undefined) {
    return <span className="text-[var(--syntax-dim)] italic">undefined</span>;
  }
  if (typeof value === "string") {
    return (
      <span className="text-[var(--syntax-val)] break-all">
        &quot;{value}&quot;
      </span>
    );
  }
  if (typeof value === "number") {
    return (
      <span className="text-[var(--syntax-num)] tabular-nums">{value}</span>
    );
  }
  if (typeof value === "boolean") {
    return <span className="text-[var(--syntax-num)]">{String(value)}</span>;
  }
  return <span className="text-foreground">{String(value)}</span>;
}

function JsonNode({
  label,
  value,
  depth,
  defaultExpandedDepth,
  expandGeneration,
  expandAllState,
  searchQuery,
}: JsonNodeProps) {
  const [expanded, setExpanded] = useState(depth < defaultExpandedDepth);

  useEffect(() => {
    if (expandAllState !== null) {
      setExpanded(expandAllState);
    }
  }, [expandGeneration, expandAllState]);

  const isExpanded = searchQuery ? true : expanded;

  if (!isExpandable(value)) {
    return (
      <div className="flex items-baseline gap-1.5 rounded px-1 py-0.5 hover:bg-foreground/[0.03]">
        <span className="inline-block size-3.5 shrink-0" />
        {label !== undefined && (
          <>
            <span className="shrink-0 text-[var(--syntax-key)]">{label}</span>
            <span className="text-[var(--syntax-dim)]">:</span>
          </>
        )}
        <JsonPrimitive value={value} />
      </div>
    );
  }

  const isArr = Array.isArray(value);
  const allEntries = getEntries(value);
  const visibleEntries = searchQuery
    ? allEntries.filter(([k, v]) => matchesSearch(k, v, searchQuery))
    : allEntries;
  const openBracket = isArr ? "[" : "{";
  const closeBracket = isArr ? "]" : "}";
  const countLabel = isArr
    ? `${allEntries.length} ${allEntries.length === 1 ? "item" : "items"}`
    : `${allEntries.length} ${allEntries.length === 1 ? "key" : "keys"}`;

  return (
    <div>
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={isExpanded}
        className="flex w-full cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-foreground/[0.03]"
      >
        {isExpanded ? (
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        {label !== undefined && (
          <>
            <span className="shrink-0 text-[var(--syntax-key)]">{label}</span>
            <span className="text-[var(--syntax-dim)]">:</span>
          </>
        )}
        <span className="text-[var(--syntax-dim)]">{openBracket}</span>
        {!isExpanded && (
          <>
            <span className="text-[11px] text-[var(--syntax-dim)]">
              {countLabel}
            </span>
            <span className="text-[var(--syntax-dim)]">{closeBracket}</span>
          </>
        )}
      </button>

      {isExpanded && (
        <div className="ml-2.5 border-l border-border pl-2.5">
          {visibleEntries.length === 0 ? (
            <div className="px-1 py-0.5 text-[11px] text-[var(--syntax-dim)] italic">
              empty
            </div>
          ) : (
            visibleEntries.map(([k, v]) => (
              <JsonNode
                key={k}
                label={k}
                value={v}
                depth={depth + 1}
                defaultExpandedDepth={defaultExpandedDepth}
                expandGeneration={expandGeneration}
                expandAllState={expandAllState}
                searchQuery={searchQuery}
              />
            ))
          )}
          <div className="px-1 py-0.5 text-[var(--syntax-dim)]">
            {closeBracket}
          </div>
        </div>
      )}
    </div>
  );
}

function JsonViewer({
  value,
  rootName,
  defaultExpandedDepth = 2,
  searchable = false,
  copyable = true,
  onCopyError,
  className,
}: JsonViewerProps) {
  const [search, setSearch] = useState("");
  const [copied, setCopied] = useState(false);
  const [expandAllState, setExpandAllState] = useState<boolean | null>(null);
  const [expandGeneration, setExpandGeneration] = useState(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const normalizedQuery = useMemo(() => search.trim().toLowerCase(), [search]);
  const expandableRoot = isExpandable(value);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(formatJsonSafe(value));
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      onCopyError?.(err);
    }
  }, [onCopyError, value]);

  const showToolbar = searchable || copyable || expandableRoot;

  return (
    <div
      data-slot="json-viewer"
      className={cn(
        "flex flex-col overflow-hidden rounded-lg border border-border bg-surface",
        className,
      )}
    >
      {showToolbar && (
        <div className="flex items-center gap-2 border-b border-border bg-card/60 px-2.5 py-1.5">
          {searchable ? (
            <div className="relative flex flex-1 items-center">
              <SearchIcon className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search keys or values..."
                aria-label="Search JSON"
                className="h-6.5 w-full rounded-md border border-input bg-background/80 pr-2 pl-7 text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
              />
            </div>
          ) : (
            <span className="flex-1 text-xs font-medium text-muted-foreground">
              {rootName ?? "JSON"}
            </span>
          )}

          {expandableRoot && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setExpandAllState(true);
                  setExpandGeneration((g) => g + 1);
                }}
                className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                Expand
              </button>
              <button
                type="button"
                onClick={() => {
                  setExpandAllState(false);
                  setExpandGeneration((g) => g + 1);
                }}
                className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                Collapse
              </button>
            </div>
          )}

          {copyable && (
            <button
              type="button"
              onClick={() => {
                void handleCopy();
              }}
              aria-label="Copy JSON"
              title={copied ? "Copied" : "Copy JSON"}
              className="inline-flex size-6.5 cursor-pointer items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:text-foreground"
            >
              {copied ? (
                <CheckIcon className="size-3.5 text-severity-success-text" />
              ) : (
                <CopyIcon className="size-3.5" />
              )}
            </button>
          )}
        </div>
      )}

      <ScrollArea className="min-h-0 flex-1 p-2.5 font-mono text-xs leading-relaxed">
        <JsonNode
          label={rootName}
          value={value}
          depth={0}
          defaultExpandedDepth={defaultExpandedDepth}
          expandGeneration={expandGeneration}
          expandAllState={expandAllState}
          searchQuery={normalizedQuery}
        />
      </ScrollArea>
    </div>
  );
}

export { JsonViewer };
