import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchRoomInsights,
  insightBatches,
  type RoomInsight,
} from "../../api/rooms";
import { createStore, useStore, type StoreApi } from "zustand";
import type { MonitorSort } from "../../utils/room/monitorSort";
import { onInsightChange } from "../../stores/insightChanges";
import type { Room } from "../../types/room";

type Snapshot = { insights: Record<string, RoomInsight>; failed: Set<string> };
export type InsightStore = StoreApi<Snapshot>;
type Slot = {
  value?: RoomInsight;
  deadline?: number;
  failed?: boolean;
};

function displayPayload(value: RoomInsight) {
  return JSON.stringify({ ...value, refreshAt: undefined });
}

export function createInsightQueue(publish: (state: Snapshot) => void) {
  const slots = new Map<string, Slot>();
  const dirty = new Set<string>();
  const controller = new AbortController();
  let debounce: ReturnType<typeof setTimeout>;
  let deadline: ReturnType<typeof setTimeout>;
  let first: number | undefined;
  let busy = false;
  let paused = false;

  function emit() {
    const insights: Snapshot["insights"] = {};
    const failed = new Set<string>();
    for (const [id, slot] of slots) {
      if (slot.value) insights[id] = slot.value;
      if (slot.failed) failed.add(id);
    }
    publish({ insights, failed });
  }

  function schedule() {
    clearTimeout(deadline);
    if (paused) return;
    let next = Infinity;
    for (const slot of slots.values())
      next = Math.min(next, slot.deadline ?? Infinity);
    if (Number.isFinite(next)) {
      deadline = setTimeout(
        () => {
          const now = Date.now();
          mark(
            [...slots]
              .filter(([, s]) => (s.deadline ?? Infinity) <= now)
              .map(([id]) => id),
          );
        },
        Math.max(0, next - Date.now()),
      );
    }
  }

  function mark(ids: string[] | null = null) {
    for (const id of ids ?? slots.keys()) {
      const slot = slots.get(id);
      if (!slot) continue;
      delete slot.deadline;
      dirty.add(id);
    }
    schedule();
    if (paused || !dirty.size) return;
    first ??= Date.now();
    if (busy) return;
    clearTimeout(debounce);
    debounce = setTimeout(
      flush,
      Math.min(250, Math.max(0, first + 1000 - Date.now())),
    );
  }

  async function flush() {
    busy = true;
    first = undefined;
    const batches = insightBatches([...dirty]);
    dirty.clear();
    // Serialize batches to bound Worker queue pressure. An event received
    // during a read belongs to the next batch, never cancel unrelated rooms.
    for (const batch of batches) {
      if (controller.signal.aborted) return;
      if (paused) {
        for (const id of batch) if (slots.has(id)) dirty.add(id);
        continue;
      }
      const ids = batch.filter((id) => slots.has(id));
      if (!ids.length) continue;
      for (const id of ids) dirty.delete(id);
      const requested = new Map(ids.map((id) => [id, slots.get(id)]));
      const result = await fetchRoomInsights(ids, controller.signal).catch(
        () => undefined,
      );
      if (controller.signal.aborted) return;
      let changed = false;
      for (const [id, slot] of requested) {
        if (!slot || slots.get(id) !== slot || dirty.has(id)) continue;
        const value = result?.[id];
        if (slot.failed !== !value) changed = true;
        slot.failed = !value;
        if (value) {
          // A different expiry alone must reschedule the read without
          // invalidating every badge and re-sorting the monitor.
          if (
            !slot.value ||
            displayPayload(slot.value) !== displayPayload(value)
          ) {
            slot.value = value;
            changed = true;
          }
          if (value.refreshAt) slot.deadline = value.refreshAt;
        } else {
          slot.deadline = Date.now() + 5000;
        }
      }
      if (changed) emit();
    }
    busy = false;
    mark([]);
  }

  function sync(rooms: Pick<Room, "enabled" | "id">[]) {
    const enabled = new Set(rooms.filter((r) => r.enabled).map((r) => r.id));
    let removed = false;
    for (const id of slots.keys()) {
      if (enabled.has(id)) continue;
      slots.delete(id);
      dirty.delete(id);
      removed = true;
    }
    const added = [...enabled].filter((id) => !slots.has(id));
    for (const id of added) slots.set(id, {});
    if (removed) emit();
    if (added.length || removed) mark(added);
  }

  function setPaused(next: boolean) {
    if (paused === next) return;
    paused = next;
    clearTimeout(debounce);
    // Keep previous values for instant sorting on return. Changes received
    // while paused stay dirty and expired entries are picked up by schedule.
    mark([]);
  }

  function close() {
    controller.abort();
    clearTimeout(debounce);
    clearTimeout(deadline);
  }
  return { sync, mark, setPaused, close };
}

type SortSnapshot = Record<string, Pick<RoomInsight, "sorting">>;

// Only the active sort key can change the order. Cards read their own live
// values from the store, never from this sorting snapshot.
function selectSort(sort: MonitorSort) {
  let previous: SortSnapshot = {};
  let checked: Snapshot | undefined;
  return (state: Snapshot) => {
    if (sort === "manual" || checked === state) return previous;
    checked = state;
    const next = state.insights;
    const ids = Object.keys(next);
    if (
      ids.length !== Object.keys(previous).length ||
      ids.some(
        (id) =>
          !previous[id] ||
          previous[id].sorting?.[sort] !== next[id].sorting?.[sort],
      )
    ) {
      previous = Object.fromEntries(
        ids.map((id) => [id, { sorting: next[id].sorting }]),
      );
    }
    return previous;
  };
}

export function useRoomInsights(
  rooms: Room[],
  active: boolean,
  sort: MonitorSort,
) {
  const [store] = useState(() =>
    createStore<Snapshot>(() => ({
      insights: {},
      failed: new Set(),
    })),
  );
  const order = useStore(
    store,
    useMemo(() => selectSort(sort), [sort]),
  );
  const failed = useStore(
    store,
    (state) => sort !== "manual" && state.failed.size > 0,
  );
  const queue = useRef<ReturnType<typeof createInsightQueue> | null>(null);
  useEffect(() => {
    const current = createInsightQueue(store.setState);
    queue.current = current;
    const unsubscribe = onInsightChange(current.mark);
    const resume = () => {
      if (document.visibilityState === "visible") current.mark();
    };
    document.addEventListener("visibilitychange", resume);
    return () => {
      document.removeEventListener("visibilitychange", resume);
      unsubscribe();
      current.close();
    };
  }, [store]);
  useEffect(() => queue.current?.setPaused(!active), [active]);
  useEffect(() => queue.current?.sync(rooms), [rooms]);
  const refreshInsights = useCallback(() => queue.current?.mark(), []);
  return { store, order, failed, refreshInsights };
}
