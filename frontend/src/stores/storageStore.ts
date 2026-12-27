import { create } from "./createStore";
import { detectBridge } from "../bridge/nativeBridge";
import {
  cancelTrashBatch,
  checkStorageNow,
  executeTrashBatchNow,
  fetchStorageSnapshot,
  fetchTrashBatch,
  pauseStorageCleanup,
  pauseTrashCountdown,
  removeBatchItem as removeBatchItemApi,
  removePendingStorageCandidate,
  restoreStorageProtection,
  resumeStorageCleanup,
  reviewStorageRecording,
  type StorageReviewResult,
  updateStorageCleanupEnabled,
  tickTrashBatch,
  updateGlobalStorageLimit,
  updateRoomStorageLimit,
  type LimitResult,
  type StorageBatch,
  type StorageSnapshot,
} from "../api/storage";

interface StorageState {
  snapshot: StorageSnapshot | null;
  batch: StorageBatch | null;
  loading: boolean;
  executingNow: boolean;
  error: string | null;
  started: boolean;
  refreshing: boolean;
  init: () => void;
  refresh: () => Promise<StorageSnapshot | null>;
  applySnapshot: (snapshot: StorageSnapshot) => void;
  tick: () => Promise<void>;
  pauseCountdown: () => Promise<void>;
  removeItem: (recordingId: string) => Promise<void>;
  executeNow: () => Promise<void>;
  cancelAndPause: () => Promise<void>;
  saveGlobalLimit: (
    bytes: number,
    confirm?: boolean,
    confirmationId?: string,
  ) => Promise<LimitResult>;
  saveRoomLimit: (
    roomId: string,
    bytes: number,
    confirm?: boolean,
    confirmationId?: string,
  ) => Promise<LimitResult>;
  checkNow: () => Promise<StorageSnapshot>;
  setEnabled: (enabled: boolean) => Promise<void>;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  restoreProtection: (recordingId: string) => Promise<void>;
  reviewRecording: (
    recordingId: string,
    action?: "confirm-missing",
  ) => Promise<StorageReviewResult>;
}

let ticking: StorageBatch | null = null;
let refreshPending = false;
let tickTimer: ReturnType<typeof setInterval> | null = null;
let visibilityBound = false;
let eventRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let windowActive = true;
let windowActiveBound = false;

function message(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export const useStorageStore = create<StorageState>()((set, get) => ({
  snapshot: null,
  batch: null,
  loading: false,
  executingNow: false,
  error: null,
  started: false,
  refreshing: false,
  init: () => {
    if (get().started) return;
    set({ started: true });
    void get().refresh();
    if (!tickTimer) {
      tickTimer = setInterval(() => {
        const { batch } = get();
        if (!batch) return;
        if (document.visibilityState !== "visible" || !windowActive) return;
        void get().tick();
      }, 1000);
    }
    if (!windowActiveBound) {
      windowActiveBound = true;
      const native = detectBridge();
      windowActive =
        document.visibilityState === "visible" &&
        (typeof document.hasFocus !== "function" || document.hasFocus());
      let activeEventSeen = false;
      void native
        .getWindowActive()
        .then((active) => {
          // A focus event that arrived while the query was in flight is newer.
          if (activeEventSeen) return;
          windowActive = active;
          if (!active) {
            void get().pauseCountdown();
            return;
          }
          if (document.visibilityState !== "visible") return;
          const { batch, refresh } = get();
          if (batch) void get().tick();
          else void refresh();
        })
        .catch(() => undefined);
      native.onWindowActive((active) => {
        activeEventSeen = true;
        if (!active) {
          windowActive = false;
          void get().pauseCountdown();
          return;
        }
        if (active === windowActive) return;
        windowActive = true;
        if (document.visibilityState !== "visible") return;
        const { batch, refresh } = get();
        if (batch) void get().tick();
        else void refresh();
      });
    }
    if (!visibilityBound) {
      visibilityBound = true;
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible") {
          void get().pauseCountdown();
          return;
        }
        if (!windowActive) return;
        const { batch, refresh } = get();
        if (batch) void get().tick();
        else void refresh();
      });
    }
  },
  refresh: async () => {
    if (get().refreshing) {
      refreshPending = true;
      return get().snapshot;
    }
    const previous = get().snapshot;
    set({ refreshing: true });
    try {
      const snapshot = await fetchStorageSnapshot();
      if (previous !== get().snapshot) return get().snapshot;
      set({
        snapshot,
        batch: snapshot.batch,
        error: null,
      });
      return snapshot;
    } catch {
      // Do not replace a valid panel with noisy transient fetch errors.
      return get().snapshot;
    } finally {
      set({ refreshing: false });
      if (refreshPending) {
        refreshPending = false;
        void get().refresh();
      }
    }
  },
  applySnapshot: (snapshot) => set({ snapshot, batch: snapshot.batch, error: null }),
  tick: async () => {
    const batch = get().batch;
    if (!batch || ticking === batch) return;
    ticking = batch;
    try {
      const next = await tickTrashBatch(batch.id, batch.revision);
      if (get().batch !== batch) return;
      if (!next || !["pending", "executing"].includes(next.status)) {
        set({ batch: null });
        void get().refresh();
        return;
      }
      // Executing ticks stay lightweight; full occupancy scans happen when the
      // batch finishes or when an SSE storage update arrives.
      if (next.id !== batch.id) return;
      if ("items" in next) {
        const snapshot = get().snapshot;
        set({ batch: next, snapshot: snapshot && { ...snapshot, batch: next } });
      } else if (next.revision === batch.revision) {
        const updated = { ...batch, ...next };
        const snapshot = get().snapshot;
        set(batch.status !== next.status && snapshot
          ? { batch: updated, snapshot: { ...snapshot, batch: updated } }
          : { batch: updated });
      } else {
        void get().refresh();
      }
    } catch {
      /* Next visible tick or SSE refresh reconciles. */
    } finally {
      if (ticking === batch) ticking = null;
    }
  },
  pauseCountdown: async () => {
    const batch = get().batch;
    if (!batch || batch.status !== "pending") return;
    try {
      await pauseTrashCountdown(batch.id);
    } catch {
      /* Long-gap tick still keeps the remaining time. */
    }
  },
  removeItem: async (recordingId) => {
    const batch = get().batch;
    if (!batch) {
      try {
        const snapshot = await removePendingStorageCandidate(recordingId);
        set({ snapshot, batch: snapshot.batch, error: null });
      } catch (error) {
        set({ error: message(error, "移除录像失败") });
      }
      return;
    }
    try {
      const next = await removeBatchItemApi(batch.id, recordingId);
      if (!next || !["pending", "executing"].includes(next.status)) {
        set({ batch: null });
        await get().refresh();
      } else {
        set({ batch: next });
        await get().refresh();
      }
    } catch (error) {
      set({ error: message(error, "移除录像失败") });
    }
  },
  executeNow: async () => {
    const batch = get().batch;
    if (!batch || batch.status !== "pending" || get().executingNow) return;
    set({ executingNow: true, error: null });
    try {
      const next = await executeTrashBatchNow(batch.id);
      if (!next || !["pending", "executing"].includes(next.status)) {
        set({ batch: null });
        await get().refresh();
      } else {
        set({ batch: next });
        if (next.status === "executing") void get().refresh();
      }
    } catch (error) {
      await get().refresh();
      set({ error: message(error, "立即执行失败") });
    } finally {
      set({ executingNow: false });
    }
  },
  cancelAndPause: async () => {
    const batch = get().batch;
    if (!batch) return;
    try {
      const result = await cancelTrashBatch(batch.id);
      set({ batch: result.batch, snapshot: result.snapshot, error: null });
    } catch (error) {
      await get().refresh();
      set({ error: message(error, "取消批次失败") });
    }
  },
  saveGlobalLimit: async (bytes, confirm = false, confirmationId) => {
    set({ loading: true, error: null });
    try {
      const result = await updateGlobalStorageLimit(bytes, confirm, confirmationId);
      if (result.status === "saved") {
        set({ snapshot: result.snapshot, batch: result.snapshot.batch });
      }
      return result;
    } catch (error) {
      set({ error: message(error, "保存全局上限失败") });
      throw error;
    } finally {
      set({ loading: false });
    }
  },
  saveRoomLimit: async (roomId, bytes, confirm = false, confirmationId) => {
    set({ loading: true, error: null });
    try {
      const result = await updateRoomStorageLimit(roomId, bytes, confirm, confirmationId);
      if (result.status === "saved") {
        set({ snapshot: result.snapshot, batch: result.snapshot.batch });
      }
      return result;
    } catch (error) {
      set({ error: message(error, "保存直播间上限失败") });
      throw error;
    } finally {
      set({ loading: false });
    }
  },
  checkNow: async () => {
    set({ loading: true, error: null });
    try {
      const snapshot = await checkStorageNow();
      set({ snapshot, batch: snapshot.batch });
      return snapshot;
    } catch (error) {
      set({ error: message(error, "检查失败") });
      throw error;
    } finally {
      set({ loading: false });
    }
  },
  setEnabled: async (enabled) => {
    set({ loading: true, error: null });
    try {
      const snapshot = await updateStorageCleanupEnabled(enabled);
      set({ snapshot, batch: snapshot.batch });
    } catch (error) {
      set({
        error: message(error, enabled ? "启用自动清理失败" : "关闭自动清理失败"),
      });
    } finally {
      set({ loading: false });
    }
  },
  pause: async () => {
    try {
      const snapshot = await pauseStorageCleanup();
      set({ snapshot, batch: snapshot.batch });
    } catch (error) {
      set({ error: message(error, "暂停自动清理失败") });
    }
  },
  resume: async () => {
    set({ loading: true, error: null });
    try {
      const snapshot = await resumeStorageCleanup();
      set({ snapshot, batch: snapshot.batch });
    } catch (error) {
      set({ error: message(error, "恢复自动清理失败") });
    } finally {
      set({ loading: false });
    }
  },
  restoreProtection: async (recordingId) => {
    set({ loading: true, error: null });
    try {
      const snapshot = await restoreStorageProtection(recordingId);
      set({ snapshot, batch: snapshot.batch });
    } catch (error) {
      set({ error: message(error, "恢复受保护录像失败") });
    } finally {
      set({ loading: false });
    }
  },
  reviewRecording: async (recordingId, action) => {
    set({ loading: true, error: null });
    try {
      const result =
        action === "confirm-missing"
          ? await reviewStorageRecording(recordingId, action)
          : await reviewStorageRecording(recordingId);
      set({ snapshot: result.snapshot, batch: result.snapshot.batch });
      return result;
    } catch (error) {
      set({ error: message(error, "重新核对录像失败") });
      throw error;
    } finally {
      set({ loading: false });
    }
  },
}));

export function refreshStorageFromEvent(): void {
  if (eventRefreshTimer) return;
  eventRefreshTimer = setTimeout(() => {
    eventRefreshTimer = null;
    const state = useStorageStore.getState();
    if (state.started) void state.refresh();
    else void fetchTrashBatch().catch(() => undefined);
  }, 150);
}
