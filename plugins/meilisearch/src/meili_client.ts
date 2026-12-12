import { type EnqueuedTask, Meilisearch, type Settings } from "meilisearch";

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
  readonly settings: Settings;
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

export interface DeleteDocumentArgs {
  readonly indexUid: string;
  readonly documentId: string;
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
  readonly deleteDocument: (args: DeleteDocumentArgs) => Promise<MeiliTaskInfo>;
  readonly deleteDocuments: (
    args: DeleteDocumentsArgs,
  ) => Promise<MeiliTaskInfo>;
  readonly createIndex: (args: CreateIndexArgs) => Promise<MeiliTaskInfo>;
  readonly deleteIndex: (args: DeleteIndexArgs) => Promise<MeiliTaskInfo>;
}

function toTaskInfo(task: EnqueuedTask): MeiliTaskInfo {
  return {
    taskUid: task.taskUid,
    indexUid: task.indexUid ?? null,
    status: task.status,
    type: task.type,
    enqueuedAt: task.enqueuedAt,
  };
}

function create(args: CreateMeiliClientArgs): MeiliClient {
  const client = new Meilisearch({
    host: args.url.replace(/\/+$/, ""),
    ...(args.masterKey.length > 0 ? { apiKey: args.masterKey } : {}),
  });

  const listIndexes = async (
    listArgs?: ListIndexesArgs,
  ): Promise<MeiliListIndexesResult> => {
    const raw = await client.getRawIndexes({
      ...(listArgs?.limit !== undefined ? { limit: listArgs.limit } : {}),
      ...(listArgs?.offset !== undefined ? { offset: listArgs.offset } : {}),
    });
    const results: MeiliIndex[] = raw.results.map((idx) => ({
      uid: idx.uid,
      primaryKey: idx.primaryKey ?? null,
      createdAt: idx.createdAt,
      updatedAt: idx.updatedAt,
    }));
    return {
      results,
      offset: raw.offset ?? listArgs?.offset ?? 0,
      limit: raw.limit ?? listArgs?.limit ?? results.length,
      total: raw.total,
    };
  };

  const search = async (searchArgs: SearchArgs): Promise<MeiliSearchResult> => {
    const params: {
      filter?: string;
      facets?: string[];
      sort?: string[];
      limit?: number;
      offset?: number;
    } = {};
    if (
      searchArgs.filter !== undefined &&
      searchArgs.filter.trim().length > 0
    ) {
      params.filter = searchArgs.filter;
    }
    if (searchArgs.facets !== undefined && searchArgs.facets.length > 0) {
      params.facets = [...searchArgs.facets];
    }
    if (searchArgs.sort !== undefined && searchArgs.sort.length > 0) {
      params.sort = [...searchArgs.sort];
    }
    if (searchArgs.limit !== undefined) {
      params.limit = searchArgs.limit;
    }
    if (searchArgs.offset !== undefined) {
      params.offset = searchArgs.offset;
    }

    const extraRequestInit =
      args.signal !== undefined ? { signal: args.signal } : undefined;
    const raw = await client
      .index<Record<string, unknown>>(searchArgs.indexUid)
      .search(searchArgs.query ?? "", params, extraRequestInit);

    return {
      hits: raw.hits.map((hit) => Object.fromEntries(Object.entries(hit))),
      query: raw.query,
      processingTimeMs: raw.processingTimeMs,
      limit: raw.limit ?? searchArgs.limit ?? 20,
      offset: raw.offset ?? searchArgs.offset ?? 0,
      estimatedTotalHits: raw.estimatedTotalHits ?? raw.hits.length,
      ...(raw.facetDistribution !== undefined
        ? { facetDistribution: raw.facetDistribution }
        : {}),
    };
  };

  const getSettings = async (
    settingsArgs: GetSettingsArgs,
  ): Promise<Record<string, unknown>> => {
    const raw = await client.index(settingsArgs.indexUid).getSettings();
    return Object.fromEntries(Object.entries(raw));
  };

  const updateSettings = async (
    updateArgs: UpdateSettingsArgs,
  ): Promise<MeiliTaskInfo> => {
    const task = await client
      .index(updateArgs.indexUid)
      .updateSettings(updateArgs.settings);
    return toTaskInfo(task);
  };

  const getDocument = async (
    docArgs: GetDocumentArgs,
  ): Promise<Record<string, unknown>> => {
    const doc = await client
      .index<Record<string, unknown>>(docArgs.indexUid)
      .getDocument(docArgs.documentId);
    return Object.fromEntries(Object.entries(doc));
  };

  const addDocuments = async (
    addArgs: AddDocumentsArgs,
  ): Promise<MeiliTaskInfo> => {
    const primaryKey = addArgs.primaryKey?.trim();
    const task = await client
      .index<Record<string, unknown>>(addArgs.indexUid)
      .addDocuments(
        [...addArgs.documents],
        primaryKey && primaryKey.length > 0 ? { primaryKey } : undefined,
      );
    return toTaskInfo(task);
  };

  const deleteDocument = async (
    deleteArgs: DeleteDocumentArgs,
  ): Promise<MeiliTaskInfo> => {
    const task = await client
      .index(deleteArgs.indexUid)
      .deleteDocument(deleteArgs.documentId);
    return toTaskInfo(task);
  };

  const deleteDocuments = async (
    deleteArgs: DeleteDocumentsArgs,
  ): Promise<MeiliTaskInfo> => {
    if (deleteArgs.documentIds.length === 1) {
      const singleId = deleteArgs.documentIds[0];
      if (singleId !== undefined) {
        return deleteDocument({
          indexUid: deleteArgs.indexUid,
          documentId: singleId,
        });
      }
    }
    const task = await client
      .index(deleteArgs.indexUid)
      .deleteDocuments([...deleteArgs.documentIds]);
    return toTaskInfo(task);
  };

  const createIndex = async (
    createArgs: CreateIndexArgs,
  ): Promise<MeiliTaskInfo> => {
    const primaryKey = createArgs.primaryKey?.trim();
    const task = await client.createIndex(
      createArgs.uid,
      primaryKey && primaryKey.length > 0 ? { primaryKey } : undefined,
    );
    return toTaskInfo(task);
  };

  const deleteIndex = async (
    deleteArgs: DeleteIndexArgs,
  ): Promise<MeiliTaskInfo> => {
    const task = await client.deleteIndex(deleteArgs.uid);
    return toTaskInfo(task);
  };

  return {
    listIndexes,
    search,
    getSettings,
    updateSettings,
    getDocument,
    addDocuments,
    deleteDocument,
    deleteDocuments,
    createIndex,
    deleteIndex,
  };
}

export const meiliClient = {
  create,
};
