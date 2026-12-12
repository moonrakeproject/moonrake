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
  SplitPane,
  StatusBadge,
} from "@moonrake/ui";
import {
  type ChangeEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

interface IndexItem {
  readonly uid: string;
  readonly primaryKey: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface ListIndexesResponse {
  readonly results: readonly IndexItem[];
  readonly total: number;
}

interface SearchResponse {
  readonly hits: readonly Record<string, unknown>[];
  readonly query: string;
  readonly processingTimeMs: number;
  readonly estimatedTotalHits: number;
  readonly facetDistribution?: Readonly<
    Record<string, Readonly<Record<string, number>>>
  >;
}

interface SettingsResponse {
  readonly indexUid: string;
  readonly settings: Record<string, unknown>;
}

interface TaskResponse {
  readonly taskUid: number;
  readonly indexUid: string | null;
  readonly status: string;
  readonly type: string;
}

type InspectorTab = "document" | "settings" | "add";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  return typeof value === "string" ? value : undefined;
}

function readNumber(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function parseListIndexes(raw: unknown): ListIndexesResponse {
  if (!isPlainRecord(raw)) {
    return { results: [], total: 0 };
  }
  const rawResults = raw["results"];
  const results: IndexItem[] = [];
  if (Array.isArray(rawResults)) {
    for (const item of rawResults) {
      if (!isPlainRecord(item)) continue;
      const uid = readString(item, "uid");
      if (!uid) continue;
      const pk = item["primaryKey"];
      results.push({
        uid,
        primaryKey: typeof pk === "string" ? pk : null,
        createdAt: readString(item, "createdAt") ?? "",
        updatedAt: readString(item, "updatedAt") ?? "",
      });
    }
  }
  return {
    results,
    total: readNumber(raw, "total") ?? results.length,
  };
}

function parseSearchResponse(raw: unknown): SearchResponse {
  if (!isPlainRecord(raw)) {
    return { hits: [], query: "", processingTimeMs: 0, estimatedTotalHits: 0 };
  }
  const rawHits = raw["hits"];
  const hits: Record<string, unknown>[] = [];
  if (Array.isArray(rawHits)) {
    for (const item of rawHits) {
      if (isPlainRecord(item)) {
        hits.push(item);
      }
    }
  }
  const rawFacets = raw["facetDistribution"];
  let facetDistribution: Record<string, Record<string, number>> | undefined;
  if (isPlainRecord(rawFacets)) {
    const parsedFacets: Record<string, Record<string, number>> = {};
    for (const [facet, counts] of Object.entries(rawFacets)) {
      if (!isPlainRecord(counts)) continue;
      const bucketCounts: Record<string, number> = {};
      for (const [label, count] of Object.entries(counts)) {
        if (typeof count === "number") {
          bucketCounts[label] = count;
        }
      }
      parsedFacets[facet] = bucketCounts;
    }
    facetDistribution = parsedFacets;
  }
  return {
    hits,
    query: readString(raw, "query") ?? "",
    processingTimeMs: readNumber(raw, "processingTimeMs") ?? 0,
    estimatedTotalHits: readNumber(raw, "estimatedTotalHits") ?? hits.length,
    facetDistribution,
  };
}

function parseSettingsResponse(raw: unknown): SettingsResponse {
  if (!isPlainRecord(raw)) {
    return { indexUid: "", settings: {} };
  }
  const rawSettings = raw["settings"];
  return {
    indexUid: readString(raw, "indexUid") ?? "",
    settings: isPlainRecord(rawSettings) ? rawSettings : {},
  };
}

function parseTaskResponse(raw: unknown): TaskResponse {
  if (!isPlainRecord(raw)) {
    return { taskUid: 0, indexUid: null, status: "enqueued", type: "unknown" };
  }
  const idx = raw["indexUid"];
  return {
    taskUid: readNumber(raw, "taskUid") ?? 0,
    indexUid: typeof idx === "string" ? idx : null,
    status: readString(raw, "status") ?? "enqueued",
    type: readString(raw, "type") ?? "unknown",
  };
}

function splitCsv(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function resolveDocumentId(
  doc: Record<string, unknown>,
  primaryKey: string | null,
): string | null {
  if (primaryKey && primaryKey in doc) {
    const val = doc[primaryKey];
    if (typeof val === "string" || typeof val === "number") {
      return String(val);
    }
  }
  for (const candidate of ["id", "_id", "uid"]) {
    if (candidate in doc) {
      const val = doc[candidate];
      if (typeof val === "string" || typeof val === "number") {
        return String(val);
      }
    }
  }
  return null;
}

function formatCellPreview(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    const text = String(value);
    return text.length > 64 ? `${text.slice(0, 61)}...` : text;
  }
  const serialized = JSON.stringify(value);
  return serialized.length > 64 ? `${serialized.slice(0, 61)}...` : serialized;
}

const DEFAULT_DOCUMENTS_JSON = JSON.stringify(
  [
    {
      id: 1,
      title: "Sample document",
      category: "general",
    },
  ],
  null,
  2,
);

export default function SearchPlaygroundPanel() {
  const { component, outputs } = useComponent();
  const canCreateIndex = useCanAction("create-index");
  const canAddDocuments = useCanAction("add-documents");
  const canDeleteDocument = useCanAction("delete-document");

  const listIndexes = useAction<
    { limit?: number; offset?: number },
    ListIndexesResponse
  >("list-indexes", { parse: parseListIndexes });
  const searchAction = useAction<
    {
      indexUid: string;
      query: string;
      filter?: string;
      facets?: string[];
      sort?: string[];
      limit?: number;
      offset?: number;
    },
    SearchResponse
  >("search", { parse: parseSearchResponse });
  const getSettings = useAction<{ indexUid: string }, SettingsResponse>(
    "get-settings",
    { parse: parseSettingsResponse },
  );
  const addDocuments = useAction<
    {
      indexUid: string;
      documents: Record<string, unknown>[];
      primaryKey?: string;
    },
    TaskResponse
  >("add-documents", { parse: parseTaskResponse });
  const deleteDocument = useAction<
    { indexUid: string; documentId: string },
    TaskResponse
  >("delete-document", { parse: parseTaskResponse });
  const createIndex = useAction<
    { uid: string; primaryKey?: string },
    TaskResponse
  >("create-index", { parse: parseTaskResponse });

  const [selectedIndex, setSelectedIndex] = useState<string>("");
  const [query, setQuery] = useState("");
  const [filterExpr, setFilterExpr] = useState("");
  const [facetsInput, setFacetsInput] = useState("");
  const [sortInput, setSortInput] = useState("");
  const [selectedDoc, setSelectedDoc] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [activeTab, setActiveTab] = useState<InspectorTab>("document");

  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newIndexUid, setNewIndexUid] = useState("");
  const [newIndexPk, setNewIndexPk] = useState("");

  const [documentsJson, setDocumentsJson] = useState(DEFAULT_DOCUMENTS_JSON);
  const [addPrimaryKey, setAddPrimaryKey] = useState("");
  const [mutationNotice, setMutationNotice] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);

  const indexes = listIndexes.data?.results ?? [];
  const activeIndexMeta = useMemo(
    () => indexes.find((idx) => idx.uid === selectedIndex) ?? null,
    [indexes, selectedIndex],
  );

  const meiliUrl = useMemo(
    () => outputs.find((out) => out.name === "MEILI_URL")?.value ?? "",
    [outputs],
  );

  const refreshIndexes = useCallback(async () => {
    const res = await listIndexes.run({ limit: 100 });
    setSelectedIndex((prev) => {
      if (prev && res.results.some((item) => item.uid === prev)) {
        return prev;
      }
      return res.results[0]?.uid ?? "";
    });
  }, [listIndexes.run]);

  useEffect(() => {
    void refreshIndexes().catch(() => {
      // Error state is managed by useAction.
    });
  }, [refreshIndexes]);

  const runSearch = useCallback(
    async (indexUid: string) => {
      if (!indexUid) return;
      const facets = splitCsv(facetsInput);
      const sort = splitCsv(sortInput);
      const res = await searchAction.run({
        indexUid,
        query,
        filter: filterExpr.trim() || undefined,
        facets: facets.length > 0 ? facets : undefined,
        sort: sort.length > 0 ? sort : undefined,
        limit: 50,
        offset: 0,
      });
      setSelectedDoc(res.hits[0] ?? null);
    },
    [facetsInput, filterExpr, query, searchAction.run, sortInput],
  );

  const runSearchRef = useRef(runSearch);
  runSearchRef.current = runSearch;
  const getSettingsRun = getSettings.run;

  useEffect(() => {
    if (!selectedIndex) {
      setSelectedDoc(null);
      return;
    }
    void runSearchRef.current(selectedIndex).catch(() => {
      // Error state is managed by useAction.
    });
    void getSettingsRun({ indexUid: selectedIndex }).catch(() => {
      // Error state is managed by useAction.
    });
  }, [selectedIndex, getSettingsRun]);

  const handleCreateIndex = async () => {
    const uid = newIndexUid.trim();
    if (!uid) {
      setMutationError("Index UID is required.");
      return;
    }
    setMutationError(null);
    setMutationNotice(null);
    try {
      const task = await createIndex.run({
        uid,
        primaryKey: newIndexPk.trim() || undefined,
      });
      setMutationNotice(`Index "${uid}" queued (task #${task.taskUid}).`);
      setNewIndexUid("");
      setNewIndexPk("");
      setShowCreateForm(false);
      await refreshIndexes();
      setSelectedIndex(uid);
    } catch (err) {
      setMutationError(
        err instanceof Error ? err.message : "Failed to create index",
      );
    }
  };

  const handleAddDocuments = async () => {
    if (!selectedIndex) return;
    setMutationError(null);
    setMutationNotice(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(documentsJson);
    } catch (err) {
      setMutationError(
        err instanceof Error
          ? `Invalid JSON: ${err.message}`
          : "Invalid JSON payload",
      );
      return;
    }

    const docs: Record<string, unknown>[] = [];
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!isPlainRecord(item)) {
          setMutationError("Every item in the JSON array must be an object.");
          return;
        }
        docs.push(item);
      }
    } else if (isPlainRecord(parsed)) {
      docs.push(parsed);
    } else {
      setMutationError("Provide a JSON object or an array of JSON objects.");
      return;
    }

    if (docs.length === 0) {
      setMutationError("Provide at least one document to index.");
      return;
    }

    try {
      const task = await addDocuments.run({
        indexUid: selectedIndex,
        documents: docs,
        primaryKey: addPrimaryKey.trim() || undefined,
      });
      setMutationNotice(
        `Queued ${docs.length} document(s) for "${selectedIndex}" (task #${task.taskUid}).`,
      );
      await runSearch(selectedIndex);
    } catch (err) {
      setMutationError(
        err instanceof Error ? err.message : "Failed to add documents",
      );
    }
  };

  const selectedDocId = useMemo(
    () =>
      selectedDoc
        ? resolveDocumentId(selectedDoc, activeIndexMeta?.primaryKey ?? null)
        : null,
    [activeIndexMeta?.primaryKey, selectedDoc],
  );

  const handleDeleteSelectedDoc = async () => {
    if (!selectedIndex || !selectedDocId) return;
    setMutationError(null);
    setMutationNotice(null);
    try {
      const task = await deleteDocument.run({
        indexUid: selectedIndex,
        documentId: selectedDocId,
      });
      setMutationNotice(
        `Deleted document "${selectedDocId}" (task #${task.taskUid}).`,
      );
      setSelectedDoc(null);
      await runSearch(selectedIndex);
    } catch (err) {
      setMutationError(
        err instanceof Error ? err.message : "Failed to delete document",
      );
    }
  };

  const hits = searchAction.data?.hits ?? [];

  const columns = useMemo<
    readonly DataTableColumn<Record<string, unknown>>[]
  >(() => {
    const keySet = new Set<string>();
    const pk = activeIndexMeta?.primaryKey;
    if (pk) keySet.add(pk);
    for (const hit of hits.slice(0, 10)) {
      for (const key of Object.keys(hit)) {
        keySet.add(key);
        if (keySet.size >= 6) break;
      }
      if (keySet.size >= 6) break;
    }
    const keys = [...keySet];
    if (keys.length === 0) {
      return [
        {
          id: "document",
          header: "Document",
          cell: (row: Record<string, unknown>) => (
            <span className="font-mono text-xs">{formatCellPreview(row)}</span>
          ),
        },
      ];
    }
    return keys.map((key) => ({
      id: key,
      header: key,
      sortable: true,
      accessor: (row: Record<string, unknown>) => row[key],
      cell: (row: Record<string, unknown>) => (
        <span className="font-mono text-xs">{formatCellPreview(row[key])}</span>
      ),
    }));
  }, [activeIndexMeta?.primaryKey, hits]);

  return (
    <div className="flex h-full min-h-[540px] flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">
              Search Playground
            </h2>
            <StatusBadge
              tone={listIndexes.error ? "critical" : "success"}
              size="sm"
              dot
            >
              {listIndexes.error
                ? "Unreachable"
                : `${indexes.length} ${indexes.length === 1 ? "index" : "indexes"}`}
            </StatusBadge>
          </div>
          <p className="text-xs text-muted-foreground">
            {component.name}
            {meiliUrl ? ` · ${meiliUrl}` : ""}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {canCreateIndex && (
            <Button
              variant="outline"
              size="sm"
              onPress={() => setShowCreateForm((prev) => !prev)}
            >
              {showCreateForm ? "Close" : "New Index"}
            </Button>
          )}
          <ActionButton
            variant="outline"
            size="sm"
            isLoading={listIndexes.isLoading}
            loadingLabel="Refreshing..."
            onAction={refreshIndexes}
          >
            Refresh
          </ActionButton>
        </div>
      </div>

      {showCreateForm && canCreateIndex && (
        <div className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-surface/60 p-3">
          <div className="min-w-44 flex-1 space-y-1">
            <label
              htmlFor="meili-new-index-uid"
              className="text-[11px] font-medium text-muted-foreground"
            >
              Index UID
            </label>
            <Input
              id="meili-new-index-uid"
              value={newIndexUid}
              onChange={(e: ChangeEvent<HTMLInputElement>) =>
                setNewIndexUid(e.target.value)
              }
              placeholder="movies"
            />
          </div>
          <div className="min-w-40 flex-1 space-y-1">
            <label
              htmlFor="meili-new-index-pk"
              className="text-[11px] font-medium text-muted-foreground"
            >
              Primary Key (optional)
            </label>
            <Input
              id="meili-new-index-pk"
              value={newIndexPk}
              onChange={(e: ChangeEvent<HTMLInputElement>) =>
                setNewIndexPk(e.target.value)
              }
              placeholder="id"
            />
          </div>
          <ActionButton
            size="sm"
            isLoading={createIndex.isLoading}
            loadingLabel="Creating..."
            onAction={handleCreateIndex}
          >
            Create Index
          </ActionButton>
        </div>
      )}

      {mutationNotice && (
        <div className="rounded-md border border-severity-success/30 bg-severity-success/10 px-3 py-2 text-xs text-severity-success-text">
          {mutationNotice}
        </div>
      )}
      {mutationError && (
        <div className="rounded-md border border-severity-critical/30 bg-severity-critical/10 px-3 py-2 text-xs text-severity-critical-text">
          {mutationError}
        </div>
      )}

      {listIndexes.error ? (
        <ErrorState
          title="Unable to load Meilisearch indexes"
          error={listIndexes.error}
          onRetry={() => {
            void refreshIndexes();
          }}
        />
      ) : indexes.length === 0 && !listIndexes.isLoading ? (
        <EmptyState
          title="No indexes yet"
          description="Create your first Meilisearch index to start indexing and querying documents."
          action={
            canCreateIndex ? (
              <Button size="sm" onPress={() => setShowCreateForm(true)}>
                Create Index
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <div className="grid grid-cols-1 gap-2 rounded-lg border border-border bg-surface/60 p-3 md:grid-cols-12">
            <div className="space-y-1 md:col-span-3">
              <label
                htmlFor="meili-index-select"
                className="text-[11px] font-medium text-muted-foreground"
              >
                Index
              </label>
              <select
                id="meili-index-select"
                value={selectedIndex}
                onChange={(e) => setSelectedIndex(e.target.value)}
                className="h-8 w-full rounded-lg border border-input bg-background px-2.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                {indexes.map((idx) => (
                  <option key={idx.uid} value={idx.uid}>
                    {idx.uid}
                    {idx.primaryKey ? ` (${idx.primaryKey})` : ""}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1 md:col-span-4">
              <label
                htmlFor="meili-search-query"
                className="text-[11px] font-medium text-muted-foreground"
              >
                Query
              </label>
              <Input
                id="meili-search-query"
                value={query}
                onChange={(e: ChangeEvent<HTMLInputElement>) =>
                  setQuery(e.target.value)
                }
                onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void runSearch(selectedIndex);
                  }
                }}
                placeholder="Search documents..."
              />
            </div>

            <div className="space-y-1 md:col-span-3">
              <label
                htmlFor="meili-search-filter"
                className="text-[11px] font-medium text-muted-foreground"
              >
                Filter
              </label>
              <Input
                id="meili-search-filter"
                value={filterExpr}
                onChange={(e: ChangeEvent<HTMLInputElement>) =>
                  setFilterExpr(e.target.value)
                }
                placeholder='genre = "Action"'
              />
            </div>

            <div className="flex items-end md:col-span-2">
              <ActionButton
                size="sm"
                className="w-full"
                isLoading={searchAction.isLoading}
                loadingLabel="Searching..."
                onAction={async () => {
                  await runSearch(selectedIndex);
                }}
              >
                Search
              </ActionButton>
            </div>

            <div className="space-y-1 md:col-span-6">
              <label
                htmlFor="meili-search-facets"
                className="text-[11px] font-medium text-muted-foreground"
              >
                Facets (comma-separated)
              </label>
              <Input
                id="meili-search-facets"
                value={facetsInput}
                onChange={(e: ChangeEvent<HTMLInputElement>) =>
                  setFacetsInput(e.target.value)
                }
                placeholder="category, author"
              />
            </div>

            <div className="space-y-1 md:col-span-6">
              <label
                htmlFor="meili-search-sort"
                className="text-[11px] font-medium text-muted-foreground"
              >
                Sort (comma-separated)
              </label>
              <Input
                id="meili-search-sort"
                value={sortInput}
                onChange={(e: ChangeEvent<HTMLInputElement>) =>
                  setSortInput(e.target.value)
                }
                placeholder="releaseYear:desc, rating:desc"
              />
            </div>
          </div>

          {searchAction.error ? (
            <ErrorState
              compact
              title="Search query failed"
              error={searchAction.error}
              onRetry={() => {
                void runSearch(selectedIndex);
              }}
            />
          ) : (
            <div className="min-h-0 flex-1">
              <SplitPane
                direction="horizontal"
                defaultSize={58}
                minSize={30}
                maxSize={75}
                className="min-h-[380px] rounded-lg border border-border"
                firstClassName="flex flex-col p-2"
                secondClassName="flex flex-col p-2"
                first={
                  <div className="flex h-full flex-col gap-2">
                    <div className="flex items-center justify-between px-1 text-xs text-muted-foreground">
                      <span className="tabular-nums">
                        {searchAction.data
                          ? `${searchAction.data.estimatedTotalHits} estimated hits · ${searchAction.data.processingTimeMs} ms`
                          : "Ready"}
                      </span>
                      {activeIndexMeta?.primaryKey && (
                        <span className="font-mono text-[11px]">
                          pk: {activeIndexMeta.primaryKey}
                        </span>
                      )}
                    </div>

                    <DataTable
                      data={hits}
                      columns={columns}
                      compact
                      stickyHeader
                      pageSize={20}
                      isLoading={searchAction.isLoading}
                      emptyTitle="No matching documents"
                      emptyDescription="Try a different query or add documents to this index."
                      getRowId={(row: Record<string, unknown>, idx: number) =>
                        resolveDocumentId(
                          row,
                          activeIndexMeta?.primaryKey ?? null,
                        ) ?? `hit-${idx}`
                      }
                      onRowClick={(row: Record<string, unknown>) => {
                        setSelectedDoc(row);
                        setActiveTab("document");
                      }}
                      className="min-h-0 flex-1"
                    />

                    {searchAction.data?.facetDistribution &&
                      Object.keys(searchAction.data.facetDistribution).length >
                        0 && (
                        <div className="rounded-md border border-border bg-surface/60 p-2 text-xs">
                          <div className="mb-1 font-medium text-muted-foreground">
                            Facet Distribution
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {Object.entries(
                              searchAction.data.facetDistribution,
                            ).map(([facet, buckets]) => (
                              <div
                                key={facet}
                                className="rounded border border-border bg-card px-2 py-1"
                              >
                                <span className="font-mono font-medium text-foreground">
                                  {facet}:
                                </span>{" "}
                                <span className="text-muted-foreground">
                                  {Object.entries(buckets)
                                    .slice(0, 5)
                                    .map(([k, v]) => `${k} (${v})`)
                                    .join(", ")}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                  </div>
                }
                second={
                  <div className="flex h-full flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1">
                        <Button
                          size="xs"
                          variant={
                            activeTab === "document" ? "default" : "outline"
                          }
                          onPress={() => setActiveTab("document")}
                        >
                          Document
                        </Button>
                        <Button
                          size="xs"
                          variant={
                            activeTab === "settings" ? "default" : "outline"
                          }
                          onPress={() => setActiveTab("settings")}
                        >
                          Settings
                        </Button>
                        {canAddDocuments && (
                          <Button
                            size="xs"
                            variant={
                              activeTab === "add" ? "default" : "outline"
                            }
                            onPress={() => setActiveTab("add")}
                          >
                            Add Docs
                          </Button>
                        )}
                      </div>

                      {activeTab === "document" &&
                        selectedDoc &&
                        selectedDocId &&
                        canDeleteDocument && (
                          <ActionButton
                            variant="destructive"
                            size="xs"
                            isLoading={deleteDocument.isLoading}
                            loadingLabel="Deleting..."
                            confirm={{
                              title: "Delete document",
                              description: `Delete document "${selectedDocId}" from index "${selectedIndex}"?`,
                              confirmLabel: "Delete",
                            }}
                            onAction={handleDeleteSelectedDoc}
                          >
                            Delete
                          </ActionButton>
                        )}
                    </div>

                    {activeTab === "document" &&
                      (selectedDoc ? (
                        <JsonViewer
                          value={selectedDoc}
                          rootName={
                            selectedDocId
                              ? `document:${selectedDocId}`
                              : "document"
                          }
                          searchable
                          copyable
                          defaultExpandedDepth={3}
                          className="min-h-0 flex-1"
                        />
                      ) : (
                        <EmptyState
                          compact
                          title="No document selected"
                          description="Click a row in the search results table to inspect its JSON fields."
                          className="min-h-0 flex-1 rounded-lg border border-border bg-surface/40"
                        />
                      ))}

                    {activeTab === "settings" &&
                      (getSettings.error ? (
                        <ErrorState
                          compact
                          title="Failed to load index settings"
                          error={getSettings.error}
                          onRetry={() => {
                            void getSettings.run({ indexUid: selectedIndex });
                          }}
                        />
                      ) : (
                        <JsonViewer
                          value={getSettings.data?.settings ?? {}}
                          rootName={`${selectedIndex}:settings`}
                          searchable
                          copyable
                          defaultExpandedDepth={2}
                          className="min-h-0 flex-1"
                        />
                      ))}

                    {activeTab === "add" && canAddDocuments && (
                      <div className="flex min-h-0 flex-1 flex-col gap-2">
                        <div className="flex items-center gap-2">
                          <Input
                            value={addPrimaryKey}
                            onChange={(e: ChangeEvent<HTMLInputElement>) =>
                              setAddPrimaryKey(e.target.value)
                            }
                            placeholder="Primary key override (optional)"
                            className="flex-1"
                          />
                          <ActionButton
                            size="sm"
                            isLoading={addDocuments.isLoading}
                            loadingLabel="Indexing..."
                            onAction={handleAddDocuments}
                          >
                            Index Documents
                          </ActionButton>
                        </div>
                        <CodeEditor
                          value={documentsJson}
                          onChange={setDocumentsJson}
                          language="json"
                          minHeight="240px"
                          ariaLabel="Documents JSON"
                          onSubmit={() => {
                            void handleAddDocuments();
                          }}
                          className="min-h-0 flex-1"
                        />
                      </div>
                    )}
                  </div>
                }
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}
