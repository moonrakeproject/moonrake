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
  useEffect,
  useMemo,
  useState,
} from "react";
import { api } from "../../api.ts";

type InspectorTab = "document" | "settings" | "add";

interface SubmittedSearch {
  readonly query: string;
  readonly filter?: string;
  readonly facets?: readonly string[];
  readonly sort?: readonly string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  const { component, outputs } = api.useComponent("meilisearch");
  const utils = api.useUtils();
  const canCreateIndex = api.meilisearch.indexes.create.useCan();
  const canAddDocuments = api.meilisearch.documents.add.useCan();
  const canDeleteDocument = api.meilisearch.documents.del.useCan();

  const [selectedIndex, setSelectedIndex] = useState<string>("");
  const [query, setQuery] = useState("");
  const [filterExpr, setFilterExpr] = useState("");
  const [facetsInput, setFacetsInput] = useState("");
  const [sortInput, setSortInput] = useState("");
  const [submittedSearch, setSubmittedSearch] = useState<SubmittedSearch>({
    query: "",
  });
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

  const listIndexesQuery = api.meilisearch.indexes.list.useQuery({
    limit: 100,
  });
  const indexes = listIndexesQuery.data?.results ?? [];

  useEffect(() => {
    if (indexes.length === 0) {
      setSelectedIndex("");
      return;
    }
    setSelectedIndex((prev) =>
      prev && indexes.some((item) => item.uid === prev)
        ? prev
        : (indexes[0]?.uid ?? ""),
    );
  }, [indexes]);

  const searchInput = useMemo(
    () => ({
      indexUid: selectedIndex,
      query: submittedSearch.query,
      filter: submittedSearch.filter,
      facets:
        submittedSearch.facets !== undefined
          ? [...submittedSearch.facets]
          : undefined,
      sort:
        submittedSearch.sort !== undefined
          ? [...submittedSearch.sort]
          : undefined,
      limit: 50,
      offset: 0,
    }),
    [selectedIndex, submittedSearch],
  );

  const searchQuery = api.meilisearch.documents.search.useQuery(searchInput, {
    enabled: selectedIndex.length > 0,
  });

  const settingsQuery = api.meilisearch.indexes.settings.useQuery(
    { indexUid: selectedIndex },
    { enabled: selectedIndex.length > 0 },
  );

  useEffect(() => {
    if (!selectedIndex) {
      setSelectedDoc(null);
      return;
    }
    setSelectedDoc(searchQuery.data?.hits[0] ?? null);
  }, [searchQuery.data, selectedIndex]);

  const createIndexMutation = api.meilisearch.indexes.create.useMutation({
    onSuccess: (task, input) => {
      setMutationNotice(`Index "${input.uid}" queued (task #${task.taskUid}).`);
      setNewIndexUid("");
      setNewIndexPk("");
      setShowCreateForm(false);
      setSelectedIndex(input.uid);
      utils.meilisearch.indexes.list.invalidate();
    },
    onError: (err) => {
      setMutationError(err.message);
    },
  });

  const addDocumentsMutation = api.meilisearch.documents.add.useMutation({
    onSuccess: (task, input) => {
      setMutationNotice(
        `Queued ${input.documents.length} document(s) for "${input.indexUid}" (task #${task.taskUid}).`,
      );
      utils.meilisearch.documents.search.invalidate();
    },
    onError: (err) => {
      setMutationError(err.message);
    },
  });

  const deleteDocumentMutation = api.meilisearch.documents.del.useMutation({
    onSuccess: (task, input) => {
      setMutationNotice(
        `Deleted document "${input.documentId}" (task #${task.taskUid}).`,
      );
      setSelectedDoc(null);
      utils.meilisearch.documents.search.invalidate();
    },
    onError: (err) => {
      setMutationError(err.message);
    },
  });

  const activeIndexMeta = useMemo(
    () => indexes.find((idx) => idx.uid === selectedIndex) ?? null,
    [indexes, selectedIndex],
  );

  const meiliUrl = outputs.MEILI_URL ?? "";

  const handleSearch = async () => {
    if (!selectedIndex) return;
    const facets = splitCsv(facetsInput);
    const sort = splitCsv(sortInput);
    const next: SubmittedSearch = {
      query,
      filter: filterExpr.trim() || undefined,
      facets: facets.length > 0 ? facets : undefined,
      sort: sort.length > 0 ? sort : undefined,
    };
    const unchanged = JSON.stringify(next) === JSON.stringify(submittedSearch);
    setSubmittedSearch(next);
    if (unchanged) {
      await searchQuery.refetch();
    }
  };

  const handleCreateIndex = async () => {
    const uid = newIndexUid.trim();
    if (!uid) {
      setMutationError("Index UID is required.");
      return;
    }
    setMutationError(null);
    setMutationNotice(null);
    try {
      await createIndexMutation.mutateAsync({
        uid,
        primaryKey: newIndexPk.trim() || undefined,
      });
    } catch {
      // Error state is handled by onError.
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
      await addDocumentsMutation.mutateAsync({
        indexUid: selectedIndex,
        documents: docs,
        primaryKey: addPrimaryKey.trim() || undefined,
      });
    } catch {
      // Error state is handled by onError.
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
      await deleteDocumentMutation.mutateAsync({
        indexUid: selectedIndex,
        documentId: selectedDocId,
      });
    } catch {
      // Error state is handled by onError.
    }
  };

  const hits = searchQuery.data?.hits ?? [];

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
              tone={listIndexesQuery.error ? "critical" : "success"}
              size="sm"
              dot
            >
              {listIndexesQuery.error
                ? "Unreachable"
                : `${indexes.length} ${indexes.length === 1 ? "index" : "indexes"}`}
            </StatusBadge>
          </div>
          <p className="text-xs text-muted-foreground">
            {component}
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
            isLoading={listIndexesQuery.isFetching}
            loadingLabel="Refreshing..."
            onAction={async () => {
              await listIndexesQuery.refetch();
            }}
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
            isLoading={createIndexMutation.isPending}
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

      {listIndexesQuery.error ? (
        <ErrorState
          title="Unable to load Meilisearch indexes"
          error={listIndexesQuery.error}
          onRetry={() => {
            void listIndexesQuery.refetch();
          }}
        />
      ) : indexes.length === 0 && !listIndexesQuery.isLoading ? (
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
                    void handleSearch();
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
                isLoading={searchQuery.isFetching}
                loadingLabel="Searching..."
                onAction={handleSearch}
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

          {searchQuery.error ? (
            <ErrorState
              compact
              title="Search query failed"
              error={searchQuery.error}
              onRetry={() => {
                void searchQuery.refetch();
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
                        {searchQuery.data
                          ? `${searchQuery.data.estimatedTotalHits} estimated hits · ${searchQuery.data.processingTimeMs} ms`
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
                      isLoading={searchQuery.isFetching}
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

                    {searchQuery.data?.facetDistribution &&
                      Object.keys(searchQuery.data.facetDistribution).length >
                        0 && (
                        <div className="rounded-md border border-border bg-surface/60 p-2 text-xs">
                          <div className="mb-1 font-medium text-muted-foreground">
                            Facet Distribution
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {Object.entries(
                              searchQuery.data.facetDistribution,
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
                            isLoading={deleteDocumentMutation.isPending}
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
                      (settingsQuery.error ? (
                        <ErrorState
                          compact
                          title="Failed to load index settings"
                          error={settingsQuery.error}
                          onRetry={() => {
                            void settingsQuery.refetch();
                          }}
                        />
                      ) : (
                        <JsonViewer
                          value={settingsQuery.data?.settings ?? {}}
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
                            isLoading={addDocumentsMutation.isPending}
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
