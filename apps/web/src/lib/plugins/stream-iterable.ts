export interface CreateStreamIterableArgs<T> {
  readonly signal?: AbortSignal;
  readonly start: (
    signal: AbortSignal,
    onEvent: (event: T) => void,
  ) => Promise<void>;
  readonly onError?: (err: unknown) => void;
}

type StreamQueueItem<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "done" }
  | { readonly kind: "error"; readonly error: unknown };

function create<T>(args: CreateStreamIterableArgs<T>): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      const queue: StreamQueueItem<T>[] = [];
      const waiters: Array<(item: StreamQueueItem<T>) => void> = [];
      let finished = false;
      let cancelled = false;

      const controller = new AbortController();
      const externalSignal = args.signal;
      const onExternalAbort = () => {
        if (!controller.signal.aborted) {
          controller.abort(externalSignal?.reason);
        }
      };

      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort(externalSignal.reason);
        } else {
          externalSignal.addEventListener("abort", onExternalAbort, {
            once: true,
          });
        }
      }

      const cleanupSignal = () => {
        externalSignal?.removeEventListener("abort", onExternalAbort);
      };

      const push = (item: StreamQueueItem<T>) => {
        if (finished) return;
        if (item.kind !== "value") {
          finished = true;
        }
        const resolve = waiters.shift();
        if (resolve) {
          resolve(item);
        } else {
          queue.push(item);
        }
        if (finished) {
          while (waiters.length > 0) {
            waiters.shift()?.({ kind: "done" });
          }
        }
      };

      const close = () => {
        cancelled = true;
        finished = true;
        queue.length = 0;
        cleanupSignal();
        if (!controller.signal.aborted) {
          controller.abort();
        }
        while (waiters.length > 0) {
          waiters.shift()?.({ kind: "done" });
        }
      };

      void (async () => {
        await args.start(controller.signal, (value) => {
          push({ kind: "value", value });
        });
      })().then(
        () => {
          cleanupSignal();
          push({ kind: "done" });
        },
        (err: unknown) => {
          cleanupSignal();
          if (!cancelled) {
            args.onError?.(err);
            push({ kind: "error", error: err });
          }
        },
      );

      const next = async (): Promise<IteratorResult<T>> => {
        if (queue.length === 0 && finished) {
          return { done: true, value: undefined };
        }
        const item =
          queue.length > 0
            ? queue.shift()
            : await new Promise<StreamQueueItem<T>>((resolve) => {
                waiters.push(resolve);
              });
        if (!item || item.kind === "done") {
          return { done: true, value: undefined };
        }
        if (item.kind === "error") {
          throw item.error;
        }
        return { done: false, value: item.value };
      };

      return {
        next,
        async return() {
          close();
          return { done: true, value: undefined };
        },
        async throw(err?: unknown) {
          close();
          throw err;
        },
      };
    },
  };
}

export const streamIterable = {
  create,
};
