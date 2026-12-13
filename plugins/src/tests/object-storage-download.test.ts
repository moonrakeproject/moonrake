import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type PluginHostBridge,
  PluginPanelHostProvider,
  type UseStreamResult,
} from "@moonrake/plugin/react";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { api } from "../api.ts";
import {
  type CompletedDownload,
  downloadAccumulator,
  type PendingDownload,
} from "../panels/object-storage/download-accumulator.ts";

describe("object-storage downloadAccumulator", () => {
  it("accumulates more than 1000 binary chunks and preserves meta contentType without truncation", async () => {
    const chunkCount = 1250;
    const chunkSize = 16;
    const pending = downloadAccumulator.create({ fileName: "archive.bin" });

    assert.equal(
      downloadAccumulator.push({
        pending,
        event: {
          event: "meta",
          data: { contentType: "application/x-tar" },
        },
      }),
      null,
    );

    const expected = new Uint8Array(chunkCount * chunkSize);
    for (let i = 0; i < chunkCount; i += 1) {
      const chunk = new Uint8Array(chunkSize);
      for (let j = 0; j < chunkSize; j += 1) {
        const value = (i * 31 + j) & 0xff;
        chunk[j] = value;
        expected[i * chunkSize + j] = value;
      }
      assert.equal(
        downloadAccumulator.push({
          pending,
          event: { event: "chunk", binaryChunk: chunk },
        }),
        null,
      );
    }

    const completed = downloadAccumulator.push({
      pending,
      event: { event: "done" },
    });

    assert.ok(completed !== null);
    assert.equal(completed.fileName, "archive.bin");
    assert.equal(completed.blob.type, "application/x-tar");
    assert.equal(completed.blob.size, expected.byteLength);
    assert.equal(pending.completed, true);
    assert.equal(pending.parts.length, 0);

    const actual = new Uint8Array(await completed.blob.arrayBuffer());
    assert.deepEqual(actual, expected);

    // Subsequent duplicate "done" or trailing chunks are ignored.
    assert.equal(
      downloadAccumulator.push({
        pending,
        event: { event: "chunk", binaryChunk: new Uint8Array([1, 2, 3]) },
      }),
      null,
    );
    assert.equal(
      downloadAccumulator.push({
        pending,
        event: { event: "done" },
      }),
      null,
    );
  });

  it("copies subarray chunks defensively so source buffer mutations do not corrupt data", async () => {
    const pending = downloadAccumulator.create({ fileName: "slice.bin" });
    const backing = new Uint8Array([99, 10, 20, 30, 88]);
    const slice = backing.subarray(1, 4);

    downloadAccumulator.push({
      pending,
      event: { event: "chunk", binaryChunk: slice },
    });

    // Mutate the backing buffer after pushing the chunk.
    backing.fill(0);

    const completed = downloadAccumulator.push({
      pending,
      event: { event: "done" },
    });

    assert.ok(completed !== null);
    assert.equal(completed.blob.type, "application/octet-stream");
    assert.deepEqual(
      new Uint8Array(await completed.blob.arrayBuffer()),
      new Uint8Array([10, 20, 30]),
    );
  });

  it("handles zero-byte files and ignores empty chunks or null pending state", async () => {
    assert.equal(
      downloadAccumulator.push({
        pending: null,
        event: { event: "done" },
      }),
      null,
    );

    const pending = downloadAccumulator.create({ fileName: "empty.txt" });
    downloadAccumulator.push({
      pending,
      event: { event: "meta", data: { contentType: "text/plain" } },
    });
    downloadAccumulator.push({
      pending,
      event: { event: "chunk", binaryChunk: new Uint8Array(0) },
    });

    const completed = downloadAccumulator.push({
      pending,
      event: { event: "done" },
    });

    assert.ok(completed !== null);
    assert.equal(completed.blob.size, 0);
    assert.equal(completed.blob.type, "text/plain");
  });

  it("clears buffered parts cleanly on error or restart", async () => {
    let pending: PendingDownload | null = downloadAccumulator.create({
      fileName: "first.bin",
    });
    downloadAccumulator.push({
      pending,
      event: { event: "meta", data: { contentType: "image/png" } },
    });
    downloadAccumulator.push({
      pending,
      event: { event: "chunk", binaryChunk: new Uint8Array([1, 2, 3, 4]) },
    });
    assert.equal(pending.parts.length, 1);

    // Simulate error / cancellation clearing buffered parts.
    downloadAccumulator.clear(pending);
    assert.equal(pending.parts.length, 0);

    // Start a fresh download without inheriting prior contentType or bytes.
    pending = downloadAccumulator.create({ fileName: "second.bin" });
    downloadAccumulator.push({
      pending,
      event: { event: "chunk", binaryChunk: new Uint8Array([7, 8]) },
    });
    const completed = downloadAccumulator.push({
      pending,
      event: { event: "done" },
    });

    assert.ok(completed !== null);
    assert.equal(completed.fileName, "second.bin");
    assert.equal(completed.blob.type, "application/octet-stream");
    assert.deepEqual(
      new Uint8Array(await completed.blob.arrayBuffer()),
      new Uint8Array([7, 8]),
    );
  });

  it("streams > 1000 chunks through useStream(undefined, { maxEvents: 1, onEvent, onError }) without dropping meta or leading chunks", async () => {
    const chunkCount = 1100;
    const expected = new Uint8Array(chunkCount * 4);
    for (let i = 0; i < chunkCount; i += 1) {
      expected[i * 4] = i & 0xff;
      expected[i * 4 + 1] = (i >> 8) & 0xff;
      expected[i * 4 + 2] = 0xaa;
      expected[i * 4 + 3] = 0x55;
    }

    let attempt = 0;
    const bridge: PluginHostBridge = {
      project: "acme",
      environment: "dev",
      namespace: "acme-dev",
      component: "storage",
      componentType: "object-storage",
      settings: {},
      outputs: {},
      allowedActions: new Set(["object-storage-objects-download"]),
      invokeAction: async () => ({}),
      async *streamAction({ signal }) {
        attempt += 1;
        if (attempt === 1) {
          yield {
            event: "meta",
            data: {
              bucket: "media",
              key: "large.bin",
              contentType: "application/pdf",
            },
          };
          for (let i = 0; i < chunkCount; i += 1) {
            if (signal?.aborted) return;
            yield {
              event: "chunk",
              binaryChunk: expected.subarray(i * 4, i * 4 + 4),
            };
          }
          yield {
            event: "done",
            data: {
              bucket: "media",
              key: "large.bin",
              bytesSent: expected.byteLength,
            },
          };
          return;
        }

        // Second attempt fails mid-stream to verify onError resets pending ref.
        yield {
          event: "chunk",
          binaryChunk: new Uint8Array([1, 2, 3]),
        };
        throw new Error("stream interrupted");
      },
    };

    const pendingRef: { current: PendingDownload | null } = { current: null };
    const completedDownloads: CompletedDownload[] = [];
    const errors: Error[] = [];
    let capturedStream:
      | UseStreamResult<{ bucket: string; key: string }, unknown>
      | undefined;

    renderToStaticMarkup(
      React.createElement(
        PluginPanelHostProvider,
        { bridge },
        React.createElement(DownloadStreamProbe, {
          pendingRef,
          onComplete: (completed) => {
            completedDownloads.push(completed);
          },
          onError: (err) => {
            errors.push(err);
          },
          onCapture: (stream) => {
            capturedStream = stream;
          },
        }),
      ),
    );

    assert.ok(capturedStream !== undefined);

    // 1. Download with > 1000 chunks succeeds intact.
    pendingRef.current = downloadAccumulator.create({ fileName: "large.bin" });
    await capturedStream.start({ bucket: "media", key: "large.bin" });

    assert.equal(completedDownloads.length, 1);
    assert.equal(pendingRef.current, null);
    const first = completedDownloads[0];
    assert.ok(first !== undefined);
    assert.equal(first.fileName, "large.bin");
    assert.equal(first.blob.type, "application/pdf");
    assert.equal(first.blob.size, expected.byteLength);
    assert.deepEqual(new Uint8Array(await first.blob.arrayBuffer()), expected);

    // 2. Failing stream triggers onError and clears pending ref & buffered parts.
    const failingPending = downloadAccumulator.create({
      fileName: "broken.bin",
    });
    pendingRef.current = failingPending;
    await capturedStream.start({ bucket: "media", key: "broken.bin" });

    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.message, "stream interrupted");
    assert.equal(pendingRef.current, null);
    assert.equal(failingPending.parts.length, 0);
    assert.equal(completedDownloads.length, 1);
  });
});

interface DownloadStreamProbeArgs {
  readonly pendingRef: { current: PendingDownload | null };
  readonly onComplete: (completed: CompletedDownload) => void;
  readonly onError: (err: Error) => void;
  readonly onCapture: (
    stream: UseStreamResult<{ bucket: string; key: string }, unknown>,
  ) => void;
}

function DownloadStreamProbe({
  pendingRef,
  onComplete,
  onError,
  onCapture,
}: DownloadStreamProbeArgs) {
  const stream = api.objectStorage.objects.download.useStream(undefined, {
    maxEvents: 1,
    onEvent: (ev) => {
      const completed = downloadAccumulator.push({
        pending: pendingRef.current,
        event: ev,
      });
      if (completed) {
        pendingRef.current = null;
        onComplete(completed);
      }
    },
    onError: (err) => {
      downloadAccumulator.clear(pendingRef.current);
      pendingRef.current = null;
      onError(err);
    },
  });
  onCapture(stream);
  return null;
}
