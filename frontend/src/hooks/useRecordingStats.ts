import { useSyncExternalStore } from "react";
import { EndpointResolver } from "../api/endpoint";
import { fetchRecordingStats, type RecordingStats } from "../api/service";
import { useServiceStore } from "../stores/serviceStore";

const empty: RecordingStats = { bytesPerSecond: 0, recordingSizes: {} };
let stats = empty;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let pending: AbortController | undefined;

async function refresh() {
  if (pending || document.visibilityState === "hidden") return;
  const key = EndpointResolver.requestKey;
  const request = new AbortController();
  pending = request;
  try {
    const next = await fetchRecordingStats(request.signal);
    if (request.signal.aborted || key !== EndpointResolver.requestKey) return;
    stats = next;
  } catch {
    if (request.signal.aborted || key !== EndpointResolver.requestKey) return;
    stats = { ...stats, bytesPerSecond: 0 };
  } finally {
    if (pending === request) pending = undefined;
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    timer = setInterval(refresh, 1000);
    document.addEventListener("visibilitychange", refresh);
    void refresh();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", refresh);
    pending?.abort();
    pending = undefined;
    stats = empty;
  };
}

const noopSubscribe = () => () => undefined;

export function useRecordingStats<T>(select: (stats: RecordingStats) => T): T {
  const connected = useServiceStore((s) => s.sseConnected);
  return useSyncExternalStore(
    connected ? subscribe : noopSubscribe,
    () => select(connected ? stats : empty),
    () => select(empty),
  );
}
