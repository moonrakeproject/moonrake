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
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../../api.ts";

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
  const { component, outputs } = api.useComponent("object-storage");
  const utils = api.useUtils();
  const canCreateBucket = api.objectStorage.buckets.create.useCan();
  const canDeleteBucket = api.objectStorage.buckets.del.useCan();
  const canUploadObject = api.objectStorage.objects.upload.useCan();
  const canDeleteObject = api.objectStorage.objects.del.useCan();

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

  const listBucketsQuery = api.objectStorage.buckets.list.useQuery();
  const buckets = listBucketsQuery.data?.buckets ?? [];

  useEffect(() => {
    if (buckets.length === 0) {
      setSelectedBucket("");
      return;
    }
    setSelectedBucket((prev) =>
      prev && buckets.some((b) => b.name === prev)
        ? prev
        : (buckets[0]?.name ?? ""),
    );
  }, [buckets]);

  const listObjectsQuery = api.objectStorage.objects.list.useQuery(
    {
      bucket: selectedBucket,
      prefix,
      delimiter: "/",
    },
    { enabled: selectedBucket.length > 0 },
  );

  const createBucketMutation = api.objectStorage.buckets.create.useMutation({
    onSuccess: (_data, input) => {
      setNewBucketName("");
      setStatusNotice(`Created bucket "${input.bucket}".`);
      setSelectedBucket(input.bucket);
      setPrefix("");
      utils.objectStorage.buckets.list.invalidate();
    },
    onError: (err) => {
      setStatusError(err.message);
    },
  });

  const deleteBucketMutation = api.objectStorage.buckets.del.useMutation({
    onSuccess: (_data, input) => {
      setStatusNotice(`Deleted bucket "${input.bucket}".`);
      setPrefix("");
      utils.objectStorage.buckets.list.invalidate();
    },
    onError: (err) => {
      setStatusError(err.message);
    },
  });

  const uploadObjectMutation = api.objectStorage.objects.upload.useMutation();

  const deleteObjectMutation = api.objectStorage.objects.del.useMutation({
    onSuccess: (_data, input) => {
      setStatusNotice(`Deleted "${input.key}".`);
      utils.objectStorage.objects.list.invalidate();
    },
    onError: (err) => {
      setStatusError(err.message);
    },
  });

  const downloadStream = api.objectStorage.objects.download.useStream();

  const endpoint = outputs.S3_ENDPOINT ?? "";
  const region = outputs.S3_REGION || "us-east-1";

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
      await createBucketMutation.mutateAsync({ bucket: name });
    } catch {
      // Error state is handled by onError.
    }
  };

  const handleDeleteBucket = async (bucketName: string) => {
    setStatusError(null);
    setStatusNotice(null);
    try {
      await deleteBucketMutation.mutateAsync({ bucket: bucketName });
    } catch {
      // Error state is handled by onError.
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
        await uploadObjectMutation.mutateAsync({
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
      utils.objectStorage.objects.list.invalidate();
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
    deleteObjectMutation.mutate({ bucket: selectedBucket, key: entry.key });
  };

  const fileEntries = useMemo<readonly FileEntry[]>(() => {
    const data = listObjectsQuery.data;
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
  }, [listObjectsQuery.data, prefix, selectedBucket]);

  return (
    <div className="flex h-full min-h-[540px] flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">
              Bucket Browser
            </h2>
            <StatusBadge
              tone={listBucketsQuery.error ? "critical" : "success"}
              size="sm"
              dot
            >
              {listBucketsQuery.error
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
            {component}
            {endpoint ? ` · ${endpoint}` : ""} · {region}
          </p>
        </div>

        <ActionButton
          variant="outline"
          size="sm"
          isLoading={listBucketsQuery.isFetching}
          loadingLabel="Refreshing..."
          onAction={async () => {
            await listBucketsQuery.refetch();
          }}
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

      {listBucketsQuery.error ? (
        <ErrorState
          title="Unable to reach SeaweedFS S3 endpoint"
          error={listBucketsQuery.error}
          onRetry={() => {
            void listBucketsQuery.refetch();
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
                      isLoading={createBucketMutation.isPending}
                      loadingLabel="..."
                      onAction={handleCreateBucket}
                    >
                      Create
                    </ActionButton>
                  </div>
                )}

                {buckets.length === 0 && !listBucketsQuery.isLoading ? (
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
                              isLoading={deleteBucketMutation.isPending}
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
                  {listObjectsQuery.error ? (
                    <ErrorState
                      compact
                      title={`Failed to list objects in "${selectedBucket}"`}
                      error={listObjectsQuery.error}
                      onRetry={() => {
                        void listObjectsQuery.refetch();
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
                      isLoading={listObjectsQuery.isFetching}
                      emptyTitle="Empty folder"
                      emptyDescription="Drop files below to upload objects into this prefix."
                      toolbar={
                        <Button
                          variant="outline"
                          size="xs"
                          onPress={() => {
                            void listObjectsQuery.refetch();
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
