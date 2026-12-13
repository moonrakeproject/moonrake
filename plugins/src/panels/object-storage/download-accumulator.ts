export interface DownloadStreamEventData {
  readonly contentType?: string;
}

export interface DownloadStreamEvent {
  readonly event: string;
  readonly data?: DownloadStreamEventData;
  readonly binaryChunk?: Uint8Array;
}

export interface PendingDownload {
  readonly fileName: string;
  contentType: string;
  parts: ArrayBuffer[];
  completed: boolean;
}

export interface CreateDownloadArgs {
  readonly fileName: string;
}

export interface PushDownloadEventArgs {
  readonly pending: PendingDownload | null;
  readonly event: DownloadStreamEvent;
}

export interface CompletedDownload {
  readonly fileName: string;
  readonly blob: Blob;
}

const DEFAULT_CONTENT_TYPE = "application/octet-stream";

function copyToArrayBuffer(chunk: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(chunk.byteLength);
  new Uint8Array(buf).set(chunk);
  return buf;
}

function create({ fileName }: CreateDownloadArgs): PendingDownload {
  return {
    fileName,
    contentType: DEFAULT_CONTENT_TYPE,
    parts: [],
    completed: false,
  };
}

function push({
  pending,
  event,
}: PushDownloadEventArgs): CompletedDownload | null {
  if (!pending || pending.completed) {
    return null;
  }

  if (event.event === "meta" && event.data?.contentType) {
    pending.contentType = event.data.contentType;
    return null;
  }

  if (event.binaryChunk && event.binaryChunk.byteLength > 0) {
    pending.parts.push(copyToArrayBuffer(event.binaryChunk));
  }

  if (event.event === "done") {
    pending.completed = true;
    const blob = new Blob(pending.parts, { type: pending.contentType });
    pending.parts = [];
    return {
      fileName: pending.fileName,
      blob,
    };
  }

  return null;
}

function clear(pending: PendingDownload | null): void {
  if (pending) {
    pending.parts = [];
  }
}

export const downloadAccumulator = {
  create,
  push,
  clear,
};
