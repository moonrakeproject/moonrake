import assert from "node:assert/strict";
import test from "node:test";
import { streamIterable } from "../src/lib/plugins/stream-iterable.ts";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("normal streaming yields buffered and live events in order and resolves subsequent next() calls immediately", async () => {
  const done = createDeferred();
  let emit: ((event: string) => void) | null = null;

  const iterable = streamIterable.create<string>({
    start: async (_signal, onEvent) => {
      emit = onEvent;
      onEvent("first");
      onEvent("second");
      await done.promise;
    },
  });

  const iterator = iterable[Symbol.asyncIterator]();

  assert.deepEqual(await iterator.next(), { done: false, value: "first" });
  assert.deepEqual(await iterator.next(), { done: false, value: "second" });

  // Pending next() resolves when a live event arrives
  const thirdPromise = iterator.next();
  emit?.("third");
  assert.deepEqual(await thirdPromise, { done: false, value: "third" });

  // Complete the stream and verify repeated next() calls never hang
  done.resolve();
  assert.deepEqual(await iterator.next(), { done: true, value: undefined });
  assert.deepEqual(await iterator.next(), { done: true, value: undefined });
  assert.deepEqual(await iterator.next(), { done: true, value: undefined });
});

test("iterator.return() aborts internal signal, clears buffered items, resolves pending next(), and drops subsequent events", async () => {
  let capturedSignal: AbortSignal | null = null;
  let emit: ((event: string) => void) | null = null;
  const streamRejection = createDeferred();
  const reportedErrors: unknown[] = [];

  const iterable = streamIterable.create<string>({
    start: async (signal, onEvent) => {
      capturedSignal = signal;
      emit = onEvent;
      onEvent("buffered-1");
      onEvent("buffered-2");
      signal.addEventListener("abort", () => {
        streamRejection.reject(new DOMException("Aborted", "AbortError"));
      });
      await streamRejection.promise;
    },
    onError: (err) => {
      reportedErrors.push(err);
    },
  });

  const iterator = iterable[Symbol.asyncIterator]();
  assert.ok(capturedSignal);
  assert.equal(capturedSignal.aborted, false);

  // Consume only the first buffered item, leaving "buffered-2" queued
  assert.deepEqual(await iterator.next(), { done: false, value: "buffered-1" });

  // Cancel via return()
  const returnResult = await iterator.return?.();
  assert.deepEqual(returnResult, { done: true, value: undefined });
  assert.equal(capturedSignal.aborted, true);

  // Buffered items were cleared and events pushed after return() are dropped
  emit?.("after-return-1");
  emit?.("after-return-2");
  assert.deepEqual(await iterator.next(), { done: true, value: undefined });
  assert.deepEqual(await iterator.next(), { done: true, value: undefined });

  // Allow aborted stream rejection microtasks to settle cleanly without calling onError
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(reportedErrors, []);
});

test("iterator.return() resolves pending next() waiters immediately", async () => {
  const done = createDeferred();
  let capturedSignal: AbortSignal | null = null;

  const iterable = streamIterable.create<string>({
    start: async (signal) => {
      capturedSignal = signal;
      await done.promise;
    },
  });

  const iterator = iterable[Symbol.asyncIterator]();
  const pending1 = iterator.next();
  const pending2 = iterator.next();

  const returnResult = await iterator.return?.();
  assert.deepEqual(returnResult, { done: true, value: undefined });
  assert.equal(capturedSignal?.aborted, true);
  assert.deepEqual(await pending1, { done: true, value: undefined });
  assert.deepEqual(await pending2, { done: true, value: undefined });

  done.resolve();
});

test("breaking out of for-await aborts the underlying stream", async () => {
  let capturedSignal: AbortSignal | null = null;
  const done = createDeferred();

  const iterable = streamIterable.create<number>({
    start: async (signal, onEvent) => {
      capturedSignal = signal;
      onEvent(1);
      onEvent(2);
      onEvent(3);
      await done.promise;
    },
  });

  const seen: number[] = [];
  for await (const value of iterable) {
    seen.push(value);
    if (value === 1) {
      break;
    }
  }

  assert.deepEqual(seen, [1]);
  assert.equal(capturedSignal?.aborted, true);
  done.resolve();
});

test("external signal abort propagates reason and removes listener on completion and cancellation", async () => {
  // 1. Async external abort propagates reason
  const external1 = new AbortController();
  let internalSignal1: AbortSignal | null = null;

  const iterable1 = streamIterable.create<string>({
    signal: external1.signal,
    start: async (signal) => {
      internalSignal1 = signal;
      await new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    },
  });

  const iter1 = iterable1[Symbol.asyncIterator]();
  assert.ok(internalSignal1);
  assert.equal(internalSignal1.aborted, false);

  const abortReason = new Error("caller cancelled");
  external1.abort(abortReason);
  assert.equal(internalSignal1.aborted, true);
  assert.equal(internalSignal1.reason, abortReason);
  await assert.rejects(() => iter1.next(), /caller cancelled/);
  assert.deepEqual(await iter1.next(), { done: true, value: undefined });

  // 2. Already-aborted external signal immediately aborts internal signal
  const external2 = new AbortController();
  const preAbortReason = new Error("already aborted");
  external2.abort(preAbortReason);

  let internalSignal2: AbortSignal | null = null;
  const iterable2 = streamIterable.create<string>({
    signal: external2.signal,
    start: async (signal) => {
      internalSignal2 = signal;
    },
  });

  const iter2 = iterable2[Symbol.asyncIterator]();
  assert.equal(internalSignal2?.aborted, true);
  assert.equal(internalSignal2?.reason, preAbortReason);
  assert.deepEqual(await iter2.next(), { done: true, value: undefined });

  // 3. Listener is removed on normal completion, error, and return() (no listener leak)
  const modes: readonly ("complete" | "error" | "return")[] = [
    "complete",
    "error",
    "return",
  ];
  for (const mode of modes) {
    const external = new AbortController();
    let activeListeners = 0;
    const origAdd = external.signal.addEventListener.bind(external.signal);
    const origRemove = external.signal.removeEventListener.bind(
      external.signal,
    );

    external.signal.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (type === "abort") activeListeners += 1;
      origAdd(type, listener, options);
    }) satisfies typeof external.signal.addEventListener;

    external.signal.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ) => {
      if (type === "abort") activeListeners -= 1;
      origRemove(type, listener, options);
    }) satisfies typeof external.signal.removeEventListener;

    const done = createDeferred();
    const iterable = streamIterable.create<string>({
      signal: external.signal,
      start: async () => {
        await done.promise;
      },
    });

    const iter = iterable[Symbol.asyncIterator]();
    assert.equal(activeListeners, 1);

    if (mode === "complete") {
      done.resolve();
      assert.deepEqual(await iter.next(), { done: true, value: undefined });
    } else if (mode === "error") {
      done.reject(new Error("boom"));
      await assert.rejects(() => iter.next(), /boom/);
    } else {
      await iter.return?.();
      done.resolve();
    }

    assert.equal(
      activeListeners,
      0,
      `expected abort listener to be cleaned up on ${mode}`,
    );
  }
});

test("stream errors invoke onError, reject after buffered events, and do not hang subsequent next() calls", async () => {
  const reported: unknown[] = [];
  const boom = new Error("stream failed");

  const iterable = streamIterable.create<string>({
    start: async (_signal, onEvent) => {
      onEvent("before-error");
      throw boom;
    },
    onError: (err) => {
      reported.push(err);
    },
  });

  const iterator = iterable[Symbol.asyncIterator]();
  assert.deepEqual(await iterator.next(), {
    done: false,
    value: "before-error",
  });
  await assert.rejects(() => iterator.next(), /stream failed/);
  assert.deepEqual(reported, [boom]);
  assert.deepEqual(await iterator.next(), { done: true, value: undefined });
});

test("iterator.throw() aborts internal signal, resolves pending next(), and rejects with thrown error", async () => {
  const done = createDeferred();
  let capturedSignal: AbortSignal | null = null;

  const iterable = streamIterable.create<string>({
    start: async (signal) => {
      capturedSignal = signal;
      await done.promise;
    },
  });

  const iterator = iterable[Symbol.asyncIterator]();
  const pendingNext = iterator.next();
  const thrown = new Error("consumer threw");

  await assert.rejects(() => {
    assert.ok(iterator.throw);
    return iterator.throw(thrown);
  }, /consumer threw/);

  assert.equal(capturedSignal?.aborted, true);
  assert.deepEqual(await pendingNext, { done: true, value: undefined });
  assert.deepEqual(await iterator.next(), { done: true, value: undefined });

  done.resolve();
});
