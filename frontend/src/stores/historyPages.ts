import { fetchRecordingGroups, fetchRecordings } from "../api/recordings";
import { listWallRecordings } from "../api/wallRecordings";
import { createSharedRequest } from "../api/sharedRequest";
import { EndpointResolver } from "../api/endpoint";

const CACHE_LIMIT = 24;

function queryKey(query: object) {
  return JSON.stringify([
    EndpointResolver.base,
    EndpointResolver.instanceId,
    Object.entries(query).filter(([, value]) => value !== undefined)
      .sort(([left], [right]) => left.localeCompare(right)),
  ]);
}

function createHistoryPageCache<Query extends object, Page>(
  loadPage: (query: Query, signal: AbortSignal) => Promise<Page>,
) {
  type Patch = (page: Page) => Page;
  const request = createSharedRequest<string, Page>();
  const pages = new Map<string, Page>();
  const pendingPatches = new Set<Patch[]>();
  const latest = new Map<string, Patch[]>();
  const listeners = new Map<string, Set<() => void>>();
  const notify = (key: string) => listeners.get(key)?.forEach((listener) => listener());

  function prune() {
    for (const key of pages.keys()) {
      if (pages.size <= CACHE_LIMIT) break;
      if (!listeners.has(key)) pages.delete(key);
    }
  }

  return {
    subscribe(query: Query, listener: () => void) {
      const key = queryKey(query);
      const subscribers = listeners.get(key) ?? new Set();
      subscribers.add(listener);
      listeners.set(key, subscribers);
      return () => {
        subscribers.delete(listener);
        if (subscribers.size > 0) return;
        listeners.delete(key);
        prune();
      };
    },
    read(query: Query) {
      return pages.get(queryKey(query));
    },
    fetch(query: Query, signal?: AbortSignal, revision: number | string = 0) {
      const key = queryKey(query);
      return request(JSON.stringify([key, revision]), async (requestSignal) => {
        const patches: Patch[] = [];
        pendingPatches.add(patches);
        latest.set(key, patches);
        try {
          const response = await loadPage(query, requestSignal);
          requestSignal.throwIfAborted();
          // Preserve changes that arrived while this snapshot was in flight.
          const page = patches.reduce<Page>((value, apply) => apply(value), response);
          if (latest.get(key) === patches) {
            pages.delete(key);
            pages.set(key, page);
            prune();
            notify(key);
          }
          return page;
        } finally {
          pendingPatches.delete(patches);
          if (latest.get(key) === patches) latest.delete(key);
        }
      }, signal);
    },
    patch(apply: Patch) {
      pages.forEach((page, key) => {
        const next = apply(page);
        if (next === page) return;
        pages.set(key, next);
        notify(key);
      });
      pendingPatches.forEach((patches) => patches.push(apply));
    },
  };
}

export const recordingHistoryPages = createHistoryPageCache(fetchRecordings);
export const recordingGroupPages = createHistoryPageCache(fetchRecordingGroups);
export const wallHistoryPageSize = 25;
export const wallHistoryPages = createHistoryPageCache(
  ({ page }: { page: number }, signal) => listWallRecordings(page, wallHistoryPageSize, signal),
);
