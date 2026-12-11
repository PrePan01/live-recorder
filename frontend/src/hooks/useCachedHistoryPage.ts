import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

export interface HistoryPageSource<Query, Page> {
  read: (query: Query) => Page | undefined;
  subscribe: (query: Query, listener: () => void) => () => void;
  fetch: (query: Query, signal: AbortSignal, revision: string) => Promise<Page>;
}

export function useCachedHistoryPage<Query, Page>(
  cache: HistoryPageSource<Query, Page>,
  query: Query,
  {
    enabled = true,
    revision,
    onLoad,
    onError,
  }: {
    enabled?: boolean;
    revision: string;
    onLoad: (page: Page) => void;
    onError: (error: unknown) => void;
  },
) {
  const subscribe = useCallback(
    (listener: () => void) => cache.subscribe(query, listener),
    [cache, query],
  );
  const result = useSyncExternalStore(subscribe, () => cache.read(query));
  const [settled, setSettled] = useState<{ query: Query; revision: string }>();

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void cache.fetch(query, controller.signal, revision)
      .then((page) => {
        if (!controller.signal.aborted) onLoad(page);
      })
      .catch((error) => {
        if (!controller.signal.aborted) onError(error);
      })
      .finally(() => {
        if (!controller.signal.aborted) setSettled({ query, revision });
      });
    return () => controller.abort();
  }, [cache, enabled, query, revision, onLoad, onError]);

  return {
    result,
    loading: enabled && !result && (settled?.query !== query || settled?.revision !== revision),
  };
}
