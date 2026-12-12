import {
  useAction,
  useCanAction,
  useComponent,
  useStreamAction,
} from "@moonrake/plugin/react";
import {
  ActionButton,
  Button,
  EmptyState,
  ErrorState,
  FileBrowser,
  type FileEntry,
  Input,
  SplitPane,
  StatusBadge,
  UploadDropzone,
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

interface BucketItem {
  readonly name: string;
  readonly creationDate: string;
}

interface ListBucketsResponse {
  readonly buckets: readonly BucketItem[];
}

interface ObjectItem {
  readonly key: string;
  readonly size: number;
  readonly lastModified: string;
  readonly etag: string;
}

interface ListObjectsResponse {
  readonly bucket: string;
  readonly prefix: string;
  readonly objects: readonly ObjectItem[];
  readonly prefixes: readonly string[];
  readonly isTruncated: boolean;
}

interface DownloadEventData {
  readonly bucket?: string;
  readonly key?: string;
  readonly contentType?: string;
  readonly bytesSent?: number;
}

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

function parseListBuckets(raw: unknown): ListBucketsResponse {
  if (!isPlainRecord(raw)) {
    return { buckets: [] };
  }
  const rawBuckets = raw["buckets"];
  const buckets: BucketItem[] = [];
  if (Array.isArray(rawBuckets)) {
    for (const item of rawBuckets) {
      if (!isPlainRecord(item)) continue;
      const name = readString(item, "name");
      if (!name) continue;
      buckets.push({
        name,
        creationDate: readString(item, "creationDate") ?? "",
      });
    }
  }
  return { buckets };
}

function parseListObjects(raw: unknown): ListObjectsResponse {
  if (!isPlainRecord(raw)) {
    return {
      bucket: "",
      prefix: "",
      objects: [],
      prefixes: [],
      isTruncated: false,
    };
  }
  const rawObjects = raw["objects"];
  const objects: ObjectItem[] = [];
  if (Array.isArray(rawObjects)) {
    for (const item of rawObjects) {
      if (!isPlainRecord(item)) continue;
      const key = readString(item, "key");
      if (!key) continue;
      objects.push({
        key,
        size: readNumber(item, "size") ?? 0,
        lastModified: readString(item, "lastModified") ?? "",
        etag: readString(item, "etag") ?? "",
      });
    }
  }
  const rawPrefixes = raw["prefixes"];
  const prefixes: string[] = [];
  if (Array.isArray(rawPrefixes)) {
    for (const item of rawPrefixes) {
      if (typeof item === "string") {
        prefixes.push(item);
      }
    }
  }
  return {
    bucket: readString(raw, "bucket") ?? "",
    prefix: readString(raw, "prefix") ?? "",
    objects,
    prefixes,
    isTruncated: Boolean(raw["isTruncated"]),
  };
}

function parseDownloadEventData(raw: unknown): DownloadEventData {
  if (!isPlainRecord(raw)) {
    return {};
  }
  return {
    bucket: readString(raw, "bucket"),
    key: readString(raw, "key"),
    contentType: readString(raw, "contentType"),
    bytesSent: readNumber(raw, "bytesSent"),
  };
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function copyToArrayBuffer(chunk: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(chunk.byteLength);
  new Uint8Array(buf).set(chunk);
  return buf;
}

function entryNameFromKey(key: string, prefix: string): string {
  const withoutPrefix = key.startsWith(prefix) ? key.slice(prefix.length) : key;
  return withoutPrefix.replace(/\/+$/, "") || key;
}

export default function BucketBrowserPanel() {
  const { component, outputs } = useComponent();
  const canCreateBucket = useCanAction("create-bucket");
  const canDeleteBucket = useCanAction("delete-bucket");
  const canUploadObject = useCanAction("upload-object");
  const canDeleteObject = useCanAction("delete-object");

  const listBuckets = useAction<Record<string, never>, ListBucketsResponse>(
    "list-buckets",
    { parse: parseListBuckets },
  );
  const createBucket = useAction<{ bucket: string }>("create-bucket");
  const deleteBucket = useAction<{ bucket: string }>("delete-bucket");
  const listObjects = useAction<
    { bucket: string; prefix: string; delimiter: string },
    ListObjectsResponse
  >("list-objects", { parse: parseListObjects });
  const uploadObject = useAction<{
    bucket: string;
    key: string;
    content: string;
    encoding: "base64" | "utf8";
    contentType: string;
  }>("upload-object");
  const deleteObject = useAction<{ bucket: string; key: string }>(
    "delete-object",
  );
  const downloadStream = useStreamAction<
    { bucket: string; key: string },
    DownloadEventData
  >("download-object", { parse: parseDownloadEventData });

  const [selectedBucket, setSelectedBucket] = useState("");
  const [prefix, setPrefix] = useState("");
  const [newBucketName, setNewBucketName] = useState("");
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | undefined>(
    undefined,
  );
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const pendingDownloadRef = useRef<{
    fileName: string;
    completed: boolean;
  } | null>(null);

  const buckets = listBuckets.data?.buckets ?? [];

  const endpoint = useMemo(
    () => outputs.find((out) => out.name === "S3_ENDPOINT")?.value ?? "",
    [outputs],
  );
  const region = useMemo(
    () => outputs.find((out) => out.name === "S3_REGION")?.value ?? "us-east-1",
    [outputs],
  );

  const refreshBuckets = useCallback(async () => {
    const res = await listBuckets.run({});
    setSelectedBucket((prev) => {
      if (prev && res.buckets.some((b) => b.name === prev)) {
        return prev;
      }
      return res.buckets[0]?.name ?? "";
    });
  }, [listBuckets.run]);

  const refreshObjects = useCallback(
    async (bucket: string, nextPrefix: string) => {
      if (!bucket) return;
      await listObjects.run({
        bucket,
        prefix: nextPrefix,
        delimiter: "/",
      });
    },
    [listObjects.run],
  );

  useEffect(() => {
    void refreshBuckets().catch(() => {
      // Error state is managed by useAction.
    });
  }, [refreshBuckets]);

  useEffect(() => {
    if (!selectedBucket) return;
    void refreshObjects(selectedBucket, prefix).catch(() => {
      // Error state is managed by useAction.
    });
  }, [selectedBucket, prefix, refreshObjects]);

  // Trigger browser file save when download stream yields its "done" event.
  useEffect(() => {
    const pending = pendingDownloadRef.current;
    if (!pending || pending.completed) return;

    const doneEvent = downloadStream.events.find((ev) => ev.event === "done");
    if (!doneEvent) return;

    pending.completed = true;
    const metaEvent = downloadStream.events.find((ev) => ev.event === "meta");
    const contentType =
      metaEvent?.data?.contentType ?? "application/octet-stream";

    const parts: ArrayBuffer[] = [];
    for (const ev of downloadStream.events) {
      if (ev.binaryChunk && ev.binaryChunk.byteLength > 0) {
        parts.push(copyToArrayBuffer(ev.binaryChunk));
      }
    }

    const blob = new Blob(parts, { type: contentType });
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = pending.fileName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(objectUrl);

    setStatusNotice(`Downloaded "${pending.fileName}" (${blob.size} bytes).`);
    downloadStream.clear();
  }, [downloadStream.clear, downloadStream.events]);

  const handleCreateBucket = async () => {
    const name = newBucketName.trim().toLowerCase();
    if (!name) {
      setStatusError("Enter a bucket name.");
      return;
    }
    setStatusError(null);
    setStatusNotice(null);
    try {
      await createBucket.run({ bucket: name });
      setNewBucketName("");
      setStatusNotice(`Created bucket "${name}".`);
      await refreshBuckets();
      setSelectedBucket(name);
      setPrefix("");
    } catch (err) {
      setStatusError(
        err instanceof Error ? err.message : "Failed to create bucket",
      );
    }
  };

  const handleDeleteBucket = async (bucketName: string) => {
    setStatusError(null);
    setStatusNotice(null);
    try {
      await deleteBucket.run({ bucket: bucketName });
      setStatusNotice(`Deleted bucket "${bucketName}".`);
      setPrefix("");
      await refreshBuckets();
    } catch (err) {
      setStatusError(
        err instanceof Error ? err.message : "Failed to delete bucket",
      );
    }
  };

  const handleUploadFiles = async (files: File[]) => {
    if (!selectedBucket || files.length === 0) return;
    setStatusError(null);
    setStatusNotice(null);
    setIsUploading(true);
    setUploadProgress(0);

    try {
      let completed = 0;
      for (const file of files) {
        const buffer = await file.arrayBuffer();
        const key = `${prefix}${file.name}`;
        await uploadObject.run({
          bucket: selectedBucket,
          key,
          content: arrayBufferToBase64(buffer),
          encoding: "base64",
          contentType: file.type || "application/octet-stream",
        });
        completed += 1;
        setUploadProgress(Math.round((completed / files.length) * 100));
      }
      setStatusNotice(
        `Uploaded ${files.length} ${files.length === 1 ? "file" : "files"} to "${selectedBucket}/${prefix}".`,
      );
      await refreshObjects(selectedBucket, prefix);
    } catch (err) {
      setStatusError(
        err instanceof Error ? err.message : "Failed to upload object",
      );
    } finally {
      setIsUploading(false);
      setUploadProgress(undefined);
    }
  };

  const handleDownloadEntry = (entry: FileEntry) => {
    if (!selectedBucket || entry.isDirectory) return;
    setStatusError(null);
    setStatusNotice(`Downloading "${entry.name}"...`);
    downloadStream.clear();
    pendingDownloadRef.current = {
      fileName: entry.name,
      completed: false,
    };
    void downloadStream.start({
      bucket: selectedBucket,
      key: entry.key,
    });
  };

  const handleDeleteEntry = (entry: FileEntry) => {
    if (!selectedBucket || entry.isDirectory) return;
    setStatusError(null);
    setStatusNotice(null);
    void deleteObject
      .run({ bucket: selectedBucket, key: entry.key })
      .then(async () => {
        setStatusNotice(`Deleted "${entry.key}".`);
        await refreshObjects(selectedBucket, prefix);
      })
      .catch((err: unknown) => {
        setStatusError(
          err instanceof Error ? err.message : "Failed to delete object",
        );
      });
  };

  const fileEntries = useMemo<readonly FileEntry[]>(() => {
    const data = listObjects.data;
    if (!data || data.bucket !== selectedBucket) {
      return [];
    }
    const entries: FileEntry[] = [];
    for (const dirPrefix of data.prefixes) {
      entries.push({
        key: dirPrefix,
        name: entryNameFromKey(dirPrefix, prefix),
        isDirectory: true,
      });
    }
    for (const obj of data.objects) {
      if (obj.key === prefix) continue;
      entries.push({
        key: obj.key,
        name: entryNameFromKey(obj.key, prefix),
        isDirectory: false,
        size: obj.size,
        lastModified: obj.lastModified || undefined,
      });
    }
    return entries;
  }, [listObjects.data, prefix, selectedBucket]);

  return (
    <div className="flex h-full min-h-[540px] flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">
              Bucket Browser
            </h2>
            <StatusBadge
              tone={listBuckets.error ? "critical" : "success"}
              size="sm"
              dot
            >
              {listBuckets.error
                ? "Unreachable"
                : `${buckets.length} ${buckets.length === 1 ? "bucket" : "buckets"}`}
            </StatusBadge>
            {downloadStream.isStreaming && (
              <StatusBadge tone="info" size="sm" dot pulse>
                Streaming download
              </StatusBadge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {component.name}
            {endpoint ? ` · ${endpoint}` : ""} · {region}
          </p>
        </div>

        <ActionButton
          variant="outline"
          size="sm"
          isLoading={listBuckets.isLoading}
          loadingLabel="Refreshing..."
          onAction={refreshBuckets}
        >
          Refresh
        </ActionButton>
      </div>

      {statusNotice && (
        <div className="rounded-md border border-severity-success/30 bg-severity-success/10 px-3 py-2 text-xs text-severity-success-text">
          {statusNotice}
        </div>
      )}
      {(statusError || downloadStream.error) && (
        <div className="rounded-md border border-severity-critical/30 bg-severity-critical/10 px-3 py-2 text-xs text-severity-critical-text">
          {statusError ?? downloadStream.error?.message}
        </div>
      )}

      {listBuckets.error ? (
        <ErrorState
          title="Unable to reach SeaweedFS S3 endpoint"
          error={listBuckets.error}
          onRetry={() => {
            void refreshBuckets();
          }}
        />
      ) : (
        <div className="min-h-0 flex-1">
          <SplitPane
            direction="horizontal"
            defaultSize={28}
            minSize={20}
            maxSize={45}
            className="min-h-[420px] rounded-lg border border-border"
            firstClassName="flex flex-col gap-3 bg-surface/40 p-3"
            secondClassName="flex flex-col gap-3 p-3"
            first={
              <div className="flex h-full flex-col gap-3">
                <div className="text-xs font-medium text-muted-foreground">
                  Buckets
                </div>

                {canCreateBucket && (
                  <div className="flex items-center gap-1.5">
                    <Input
                      value={newBucketName}
                      onChange={(e: ChangeEvent<HTMLInputElement>) =>
                        setNewBucketName(e.target.value)
                      }
                      onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleCreateBucket();
                        }
                      }}
                      placeholder="new-bucket-name"
                      aria-label="New bucket name"
                    />
                    <ActionButton
                      size="sm"
                      isLoading={createBucket.isLoading}
                      loadingLabel="..."
                      onAction={handleCreateBucket}
                    >
                      Create
                    </ActionButton>
                  </div>
                )}

                {buckets.length === 0 && !listBuckets.isLoading ? (
                  <EmptyState
                    compact
                    title="No buckets"
                    description="Create a bucket to start storing objects."
                  />
                ) : (
                  <div className="min-h-0 flex-1 space-y-1 overflow-auto">
                    {buckets.map((bucket) => {
                      const active = bucket.name === selectedBucket;
                      return (
                        <div
                          key={bucket.name}
                          className={`flex items-center justify-between gap-1 rounded-md border px-2.5 py-1.5 text-xs transition-colors ${
                            active
                              ? "border-primary/40 bg-primary/10 text-foreground"
                              : "border-transparent hover:bg-muted/60 text-muted-foreground"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedBucket(bucket.name);
                              setPrefix("");
                            }}
                            className="min-w-0 flex-1 cursor-pointer truncate text-left font-mono"
                          >
                            {bucket.name}
                          </button>

                          {canDeleteBucket && active && (
                            <ActionButton
                              variant="destructive"
                              size="xs"
                              isLoading={deleteBucket.isLoading}
                              confirm={{
                                title: "Delete bucket",
                                description: `Delete empty bucket "${bucket.name}"?`,
                                confirmLabel: "Delete",
                                confirmInput: bucket.name,
                              }}
                              onAction={async () => {
                                await handleDeleteBucket(bucket.name);
                              }}
                            >
                              Delete
                            </ActionButton>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            }
            second={
              !selectedBucket ? (
                <EmptyState
                  title="Select a bucket"
                  description="Choose a bucket on the left to browse, upload, and download objects."
                  className="h-full"
                />
              ) : (
                <div className="flex h-full flex-col gap-3">
                  {listObjects.error ? (
                    <ErrorState
                      compact
                      title={`Failed to list objects in "${selectedBucket}"`}
                      error={listObjects.error}
                      onRetry={() => {
                        void refreshObjects(selectedBucket, prefix);
                      }}
                    />
                  ) : (
                    <FileBrowser
                      entries={fileEntries}
                      prefix={prefix}
                      rootLabel={selectedBucket}
                      onNavigate={(nextPrefix: string) => setPrefix(nextPrefix)}
                      onDownload={handleDownloadEntry}
                      onDelete={canDeleteObject ? handleDeleteEntry : undefined}
                      isLoading={listObjects.isLoading}
                      emptyTitle="Empty folder"
                      emptyDescription="Drop files below to upload objects into this prefix."
                      toolbar={
                        <Button
                          variant="outline"
                          size="xs"
                          onPress={() => {
                            void refreshObjects(selectedBucket, prefix);
                          }}
                        >
                          Reload
                        </Button>
                      }
                      className="min-h-0 flex-1"
                    />
                  )}

                  {canUploadObject && (
                    <UploadDropzone
                      onFiles={handleUploadFiles}
                      isUploading={isUploading}
                      progress={uploadProgress}
                      title={`Upload files to ${selectedBucket}/${prefix}`}
                      description="Files are uploaded via the SeaweedFS S3 API."
                      className="py-5"
                    />
                  )}
                </div>
              )
            }
          />
        </div>
      )}
    </div>
  );
}
