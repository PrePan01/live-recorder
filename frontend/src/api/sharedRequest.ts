/** Share a request until its last caller leaves. */
export function createSharedRequest<Key, Result>() {
  type Request = {
    controller: AbortController;
    promise: Promise<Result>;
    callers: number;
  };
  const pending = new Map<Key, Request>();

  return function request(
    key: Key,
    load: (signal: AbortSignal) => Promise<Result>,
    signal?: AbortSignal,
  ): Promise<Result> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let entry = pending.get(key);
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const promise = Promise.resolve().then(() => load(controller.signal)).finally(() => {
        if (pending.get(key)?.promise === promise) pending.delete(key);
      });
      entry = { controller, promise, callers: 0 };
      pending.set(key, entry);
    }

    const shared = entry;
    shared.callers++;
    let abort: (() => void) | undefined;
    const result = signal
      ? new Promise<Result>((resolve, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
          void shared.promise.then(resolve, reject);
        })
      : shared.promise;
    return result.finally(() => {
      if (abort) signal?.removeEventListener("abort", abort);
      shared.callers--;
      // A new effect can adopt the same request during a React cleanup/setup.
      if (!shared.callers) queueMicrotask(() => {
        if (!shared.callers && pending.get(key) === shared) shared.controller.abort();
      });
    });
  };
}
