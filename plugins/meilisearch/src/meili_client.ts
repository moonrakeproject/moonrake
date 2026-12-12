export interface MeiliIndex {
  readonly uid: string;
  readonly primaryKey: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MeiliListIndexesResult {
  readonly results: readonly MeiliIndex[];
  readonly offset: number;
  readonly limit: number;
  readonly total: number;
}

export interface MeiliSearchResult {
  readonly hits: readonly Record<string, unknown>[];
  readonly query: string;
  readonly processingTimeMs: number;
  readonly limit: number;
  readonly offset: number;
  readonly estimatedTotalHits: number;
  readonly facetDistribution?: Readonly<
    Record<string, Readonly<Record<string, number>>>
  >;
}

export interface MeiliTaskInfo {
  readonly taskUid: number;
  readonly indexUid: string | null;
  readonly status: string;
  readonly type: string;
  readonly enqueuedAt: string;
}

export interface CreateMeiliClientArgs {
  readonly url: string;
  readonly masterKey: string;
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
}

export interface ListIndexesArgs {
  readonly limit?: number;
  readonly offset?: number;
}

export interface SearchArgs {
  readonly indexUid: string;
  readonly query?: string;
  readonly filter?: string;
  readonly facets?: readonly string[];
  readonly sort?: readonly string[];
  readonly limit?: number;
  readonly offset?: number;
}

export interface GetSettingsArgs {
  readonly indexUid: string;
}

export interface UpdateSettingsArgs {
  readonly indexUid: string;
  readonly settings: Readonly<Record<string, unknown>>;
}

export interface GetDocumentArgs {
  readonly indexUid: string;
  readonly documentId: string;
}

export interface AddDocumentsArgs {
  readonly indexUid: string;
  readonly documents: readonly Record<string, unknown>[];
  readonly primaryKey?: string;
}

export interface DeleteDocumentsArgs {
  readonly indexUid: string;
  readonly documentIds: readonly string[];
}

export interface CreateIndexArgs {
  readonly uid: string;
  readonly primaryKey?: string;
}

export interface DeleteIndexArgs {
  readonly uid: string;
}

export interface MeiliClientErrorArgs {
  readonly message: string;
  readonly status: number;
  readonly code?: string;
  readonly type?: string;
  readonly link?: string;
}

export class MeiliClientError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly type?: string;
  readonly link?: string;

  constructor(args: MeiliClientErrorArgs) {
    super(args.message);
    this.name = "MeiliClientError";
    this.status = args.status;
    this.code = args.code;
    this.type = args.type;
    this.link = args.link;
  }
}

export interface MeiliClient {
  readonly listIndexes: (
    args?: ListIndexesArgs,
  ) => Promise<MeiliListIndexesResult>;
  readonly search: (args: SearchArgs) => Promise<MeiliSearchResult>;
  readonly getSettings: (
    args: GetSettingsArgs,
  ) => Promise<Record<string, unknown>>;
  readonly updateSettings: (args: UpdateSettingsArgs) => Promise<MeiliTaskInfo>;
  readonly getDocument: (
    args: GetDocumentArgs,
  ) => Promise<Record<string, unknown>>;
  readonly addDocuments: (args: AddDocumentsArgs) => Promise<MeiliTaskInfo>;
  readonly deleteDocuments: (
    args: DeleteDocumentsArgs,
  ) => Promise<MeiliTaskInfo>;
  readonly createIndex: (args: CreateIndexArgs) => Promise<MeiliTaskInfo>;
  readonly deleteIndex: (args: DeleteIndexArgs) => Promise<MeiliTaskInfo>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = obj[key];
  return typeof val === "string" ? val : undefined;
}

function readNumber(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function parseMeiliIndex(raw: unknown): MeiliIndex {
  if (!isPlainRecord(raw)) {
    throw new Error("Invalid Meilisearch index object");
  }
  const uid = readString(raw, "uid") ?? "";
  const primaryKeyVal = raw["primaryKey"];
  const primaryKey = typeof primaryKeyVal === "string" ? primaryKeyVal : null;
  const createdAt = readString(raw, "createdAt") ?? "";
  const updatedAt = readString(raw, "updatedAt") ?? "";
  return { uid, primaryKey, createdAt, updatedAt };
}

function parseTaskInfo(raw: unknown): MeiliTaskInfo {
  if (!isPlainRecord(raw)) {
    throw new Error("Invalid Meilisearch task response");
  }
  const taskUid = readNumber(raw, "taskUid") ?? readNumber(raw, "uid") ?? 0;
  const indexUidVal = raw["indexUid"];
  const indexUid = typeof indexUidVal === "string" ? indexUidVal : null;
  const status = readString(raw, "status") ?? "enqueued";
  const type = readString(raw, "type") ?? "unknown";
  const enqueuedAt = readString(raw, "enqueuedAt") ?? "";
  return { taskUid, indexUid, status, type, enqueuedAt };
}

function parseFacetDistribution(
  raw: unknown,
): Readonly<Record<string, Readonly<Record<string, number>>>> | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const result: Record<string, Record<string, number>> = {};
  for (const [facet, counts] of Object.entries(raw)) {
    if (!isPlainRecord(counts)) {
      continue;
    }
    const facetCounts: Record<string, number> = {};
    for (const [bucket, count] of Object.entries(counts)) {
      if (typeof count === "number" && Number.isFinite(count)) {
        facetCounts[bucket] = count;
      }
    }
    result[facet] = facetCounts;
  }
  return result;
}

function create(args: CreateMeiliClientArgs): MeiliClient {
  const baseUrl = args.url.replace(/\/+$/, "");
  const fetchFn = args.fetchFn ?? fetch;

  const request = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (args.masterKey.length > 0) {
      headers["Authorization"] = `Bearer ${args.masterKey}`;
    }
    let payload: string | undefined;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }

    const res = await fetchFn(`${baseUrl}${path}`, {
      method,
      headers,
      body: payload,
      signal: args.signal,
    });

    const text = await res.text();
    let parsed: unknown;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }

    if (!res.ok) {
      if (isPlainRecord(parsed)) {
        const message =
          readString(parsed, "message") ??
          `Meilisearch request failed with status ${res.status}`;
        throw new MeiliClientError({
          message,
          status: res.status,
          code: readString(parsed, "code"),
          type: readString(parsed, "type"),
          link: readString(parsed, "link"),
        });
      }
      throw new MeiliClientError({
        message:
          text.trim().length > 0
            ? text.trim()
            : `Meilisearch request failed with status ${res.status}`,
        status: res.status,
      });
    }

    return parsed;
  };

  const listIndexes = async (
    listArgs?: ListIndexesArgs,
  ): Promise<MeiliListIndexesResult> => {
    const params = new URLSearchParams();
    if (listArgs?.limit !== undefined) {
      params.set("limit", String(listArgs.limit));
    }
    if (listArgs?.offset !== undefined) {
      params.set("offset", String(listArgs.offset));
    }
    const qs = params.toString();
    const raw = await request(
      "GET",
      `/indexes${qs.length > 0 ? `?${qs}` : ""}`,
    );
    if (Array.isArray(raw)) {
      const results = raw.map(parseMeiliIndex);
      return {
        results,
        offset: listArgs?.offset ?? 0,
        limit: listArgs?.limit ?? results.length,
        total: results.length,
      };
    }
    if (!isPlainRecord(raw)) {
      throw new Error("Invalid Meilisearch listIndexes response");
    }
    const rawResults = raw["results"];
    const results = Array.isArray(rawResults)
      ? rawResults.map(parseMeiliIndex)
      : [];
    return {
      results,
      offset: readNumber(raw, "offset") ?? 0,
      limit: readNumber(raw, "limit") ?? results.length,
      total: readNumber(raw, "total") ?? results.length,
    };
  };

  const search = async (searchArgs: SearchArgs): Promise<MeiliSearchResult> => {
    const body: Record<string, unknown> = {
      q: searchArgs.query ?? "",
    };
    if (
      searchArgs.filter !== undefined &&
      searchArgs.filter.trim().length > 0
    ) {
      body["filter"] = searchArgs.filter;
    }
    if (searchArgs.facets !== undefined && searchArgs.facets.length > 0) {
      body["facets"] = [...searchArgs.facets];
    }
    if (searchArgs.sort !== undefined && searchArgs.sort.length > 0) {
      body["sort"] = [...searchArgs.sort];
    }
    if (searchArgs.limit !== undefined) {
      body["limit"] = searchArgs.limit;
    }
    if (searchArgs.offset !== undefined) {
      body["offset"] = searchArgs.offset;
    }

    const encodedUid = encodeURIComponent(searchArgs.indexUid);
    const raw = await request("POST", `/indexes/${encodedUid}/search`, body);
    if (!isPlainRecord(raw)) {
      throw new Error("Invalid Meilisearch search response");
    }
    const rawHits = raw["hits"];
    const hits: Record<string, unknown>[] = [];
    if (Array.isArray(rawHits)) {
      for (const hit of rawHits) {
        if (isPlainRecord(hit)) {
          hits.push(hit);
        }
      }
    }
    const facetDistribution = parseFacetDistribution(raw["facetDistribution"]);
    return {
      hits,
      query: readString(raw, "query") ?? searchArgs.query ?? "",
      processingTimeMs: readNumber(raw, "processingTimeMs") ?? 0,
      limit: readNumber(raw, "limit") ?? searchArgs.limit ?? 20,
      offset: readNumber(raw, "offset") ?? searchArgs.offset ?? 0,
      estimatedTotalHits:
        readNumber(raw, "estimatedTotalHits") ??
        readNumber(raw, "totalHits") ??
        hits.length,
      ...(facetDistribution !== undefined ? { facetDistribution } : {}),
    };
  };

  const getSettings = async (
    settingsArgs: GetSettingsArgs,
  ): Promise<Record<string, unknown>> => {
    const encodedUid = encodeURIComponent(settingsArgs.indexUid);
    const raw = await request("GET", `/indexes/${encodedUid}/settings`);
    if (!isPlainRecord(raw)) {
      throw new Error("Invalid Meilisearch settings response");
    }
    return raw;
  };

  const updateSettings = async (
    updateArgs: UpdateSettingsArgs,
  ): Promise<MeiliTaskInfo> => {
    const encodedUid = encodeURIComponent(updateArgs.indexUid);
    const raw = await request(
      "PATCH",
      `/indexes/${encodedUid}/settings`,
      updateArgs.settings,
    );
    return parseTaskInfo(raw);
  };

  const getDocument = async (
    docArgs: GetDocumentArgs,
  ): Promise<Record<string, unknown>> => {
    const encodedUid = encodeURIComponent(docArgs.indexUid);
    const encodedDocId = encodeURIComponent(docArgs.documentId);
    const raw = await request(
      "GET",
      `/indexes/${encodedUid}/documents/${encodedDocId}`,
    );
    if (!isPlainRecord(raw)) {
      throw new Error("Invalid Meilisearch document response");
    }
    return raw;
  };

  const addDocuments = async (
    addArgs: AddDocumentsArgs,
  ): Promise<MeiliTaskInfo> => {
    const encodedUid = encodeURIComponent(addArgs.indexUid);
    const qs =
      addArgs.primaryKey !== undefined && addArgs.primaryKey.trim().length > 0
        ? `?primaryKey=${encodeURIComponent(addArgs.primaryKey.trim())}`
        : "";
    const raw = await request(
      "POST",
      `/indexes/${encodedUid}/documents${qs}`,
      addArgs.documents,
    );
    return parseTaskInfo(raw);
  };

  const deleteDocuments = async (
    deleteArgs: DeleteDocumentsArgs,
  ): Promise<MeiliTaskInfo> => {
    const encodedUid = encodeURIComponent(deleteArgs.indexUid);
    if (deleteArgs.documentIds.length === 1) {
      const singleId = deleteArgs.documentIds[0];
      if (singleId !== undefined) {
        const raw = await request(
          "DELETE",
          `/indexes/${encodedUid}/documents/${encodeURIComponent(singleId)}`,
        );
        return parseTaskInfo(raw);
      }
    }
    const raw = await request(
      "POST",
      `/indexes/${encodedUid}/documents/delete-batch`,
      deleteArgs.documentIds,
    );
    return parseTaskInfo(raw);
  };

  const createIndex = async (
    createArgs: CreateIndexArgs,
  ): Promise<MeiliTaskInfo> => {
    const body: Record<string, unknown> = { uid: createArgs.uid };
    if (
      createArgs.primaryKey !== undefined &&
      createArgs.primaryKey.trim().length > 0
    ) {
      body["primaryKey"] = createArgs.primaryKey.trim();
    }
    const raw = await request("POST", "/indexes", body);
    return parseTaskInfo(raw);
  };

  const deleteIndex = async (
    deleteArgs: DeleteIndexArgs,
  ): Promise<MeiliTaskInfo> => {
    const encodedUid = encodeURIComponent(deleteArgs.uid);
    const raw = await request("DELETE", `/indexes/${encodedUid}`);
    return parseTaskInfo(raw);
  };

  return {
    listIndexes,
    search,
    getSettings,
    updateSettings,
    getDocument,
    addDocuments,
    deleteDocuments,
    createIndex,
    deleteIndex,
  };
}

export const meiliClient = {
  create,
};
