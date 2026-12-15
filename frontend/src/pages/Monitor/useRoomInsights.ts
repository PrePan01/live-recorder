import { useEffect, useRef, useState } from "react";
import {
  fetchRoomInsights,
  insightBatches,
  type RoomInsight,
} from "../../api/rooms";
import { onInsightChange } from "../../stores/insightChanges";
import type { Room } from "../../types/room";

type Snapshot = { insights: Record<string, RoomInsight>; failed: Set<string> };
type Slot = { value?: RoomInsight; deadline?: number; failed?: boolean };

export function createInsightQueue(publish: (state: Snapshot) => void) {
  const slots = new Map<string, Slot>();
  const dirty = new Set<string>();
  const controller = new AbortController();
  let debounce: ReturnType<typeof setTimeout>;
  let deadline: ReturnType<typeof setTimeout>;
  let first: number | undefined;
  let busy = false;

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
    if (!dirty.size) return;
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
      const ids = batch.filter((id) => slots.has(id));
      if (!ids.length) continue;
      for (const id of ids) dirty.delete(id);
      const requested = new Map(ids.map((id) => [id, slots.get(id)]));
      const result = await fetchRoomInsights(ids, controller.signal).catch(
        () => undefined,
      );
      if (controller.signal.aborted) return;
      for (const [id, slot] of requested) {
        if (!slot || slots.get(id) !== slot || dirty.has(id)) continue;
        const value = result?.[id];
        slot.failed = !value;
        if (value) {
          slot.value = value;
          if (value.refreshAt) slot.deadline = value.refreshAt;
        } else {
          slot.deadline = Date.now() + 5000;
        }
      }
      emit();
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

  function close() {
    controller.abort();
    clearTimeout(debounce);
    clearTimeout(deadline);
  }
  return { sync, mark, close };
}

export function useRoomInsights(rooms: Room[]) {
  const [snapshot, setSnapshot] = useState<Snapshot>({
    insights: {},
    failed: new Set(),
  });
  const queue = useRef<ReturnType<typeof createInsightQueue> | null>(null);
  useEffect(() => {
    const current = createInsightQueue(setSnapshot);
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
  }, []);
  useEffect(() => queue.current?.sync(rooms), [rooms]);
  return { ...snapshot, refreshInsights: () => queue.current?.mark() };
}
