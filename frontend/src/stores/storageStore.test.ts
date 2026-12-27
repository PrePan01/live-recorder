import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StorageBatch, StorageSnapshot } from "../api/storage";

const { activeCallbacks, getWindowActive, api } = vi.hoisted(() => ({
  activeCallbacks: [] as Array<(active: boolean) => void>,
  getWindowActive: vi.fn(),
  api: {
    cancelTrashBatch: vi.fn(),
    checkStorageNow: vi.fn(),
    executeTrashBatchNow: vi.fn(),
    fetchStorageSnapshot: vi.fn(),
    fetchTrashBatch: vi.fn(),
    pauseStorageCleanup: vi.fn(),
    pauseTrashCountdown: vi.fn(),
    removeBatchItem: vi.fn(),
    removePendingStorageCandidate: vi.fn(),
    restoreStorageProtection: vi.fn(),
    resumeStorageCleanup: vi.fn(),
    reviewStorageRecording: vi.fn(),
    tickTrashBatch: vi.fn(),
    updateGlobalStorageLimit: vi.fn(),
    updateStorageCleanupEnabled: vi.fn(),
    updateRoomStorageLimit: vi.fn(),
  },
}));

vi.mock("../bridge/nativeBridge", () => ({
  detectBridge: () => ({
    isDesktop: false,
    getWindowActive: () => getWindowActive(),
    onWindowActive: (cb: (active: boolean) => void) => {
      activeCallbacks.push(cb);
      return () => {};
    },
  }),
}));

vi.mock("../api/storage", () => api);

const batch: StorageBatch = {
  id: "batch-1",
  status: "pending",
  createdAt: "2026-12-23T00:00:00.000Z",
  remainingMs: 60_000,
  totalFiles: 1,
  totalBytes: 1024,
  items: [
    {
      recordingId: "rec-1",
      roomId: "room-1",
      roomName: "测试直播间",
      title: "测试录像",
      hitScope: "global",
      sizeBytes: 1024,
      primaryPath: "/recordings/one.mp4",
      fileCreatedAt: "2026-12-22T00:00:00.000Z",
      startedAt: "2026-12-22T00:00:00.000Z",
      files: [
        {
          path: "/recordings/one.mp4",
          role: "video",
          sizeBytes: 1024,
          createdAt: "2026-12-22T00:00:00.000Z",
        },
      ],
    },
  ],
  reason: null,
};

function makeSnapshot(
  overrides: Partial<StorageSnapshot> = {},
): StorageSnapshot {
  return {
    enabled: true,
    paused: false,
    pausedReason: null,
    native: { available: true },
    occupancy: {
      heldBytes: 1024,
      completedBytes: 1024,
      recordingBytes: 0,
      unavailableBytes: 0,
      unmanagedBytes: 0,
      unmanagedFiles: 0,
      pendingTrashBytes: 0,
      files: 1,
    },
    global: {
      limitBytes: 1024,
      occupiedBytes: 1024,
      overBytes: 1024,
      effectiveLimitBytes: 1024,
    },
    rooms: [],
    protected: [],
    pendingReview: [],
    results: [],
    batch: { ...batch },
    uncleanable: [],
    blocked: [],
    lastReason: null,
    ...overrides,
  };
}

async function loadStore() {
  vi.resetModules();
  return import("./storageStore");
}

type StoreHook = Awaited<ReturnType<typeof loadStore>>["useStorageStore"];
type StorageState = ReturnType<StoreHook["getState"]>;

function patchStore(useStorageStore: StoreHook, partial: Partial<StorageState>) {
  useStorageStore.setState((state) => ({ ...state, ...partial }));
}

function stubDocument() {
  const visibilityListeners: Array<() => void> = [];
  const doc = {
    visibilityState: "visible",
    hasFocus: () => true,
    addEventListener: (type: string, listener: () => void) => {
      if (type === "visibilitychange") visibilityListeners.push(listener);
    },
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal("document", doc);
  return { doc, visibilityListeners };
}

beforeEach(() => {
  vi.resetAllMocks();
  activeCallbacks.length = 0;
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("窗口未激活时暂停回收站倒计时，重新激活后立即继续", async () => {
  vi.useFakeTimers();
  const { doc, visibilityListeners } = stubDocument();
  api.fetchStorageSnapshot.mockResolvedValue(makeSnapshot());
  api.tickTrashBatch.mockResolvedValue({ ...batch, remainingMs: 59_000 });
  let resolveActive: (active: boolean) => void = () => {};
  getWindowActive.mockImplementation(
    () => new Promise<boolean>((resolve) => { resolveActive = resolve; }),
  );

  const { useStorageStore } = await loadStore();
  useStorageStore.getState().init();
  await vi.advanceTimersByTimeAsync(0);
  expect(useStorageStore.getState().batch?.remainingMs).toBe(60_000);
  api.tickTrashBatch.mockClear();

  // 初始查询尚未返回时窗口失焦，随后过期查询不能覆盖失焦状态。
  const notifyActive = activeCallbacks.at(-1);
  expect(notifyActive).toBeTypeOf("function");
  notifyActive?.(false);
  resolveActive(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(api.tickTrashBatch).not.toHaveBeenCalled();
  expect(api.pauseTrashCountdown).toHaveBeenCalledWith("batch-1");

  // 重新激活后立即同步一次，再恢复每秒推进。
  notifyActive?.(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(api.tickTrashBatch).toHaveBeenCalledTimes(1);
  expect(useStorageStore.getState().batch?.remainingMs).toBe(59_000);
  await vi.advanceTimersByTimeAsync(1000);
  expect(api.tickTrashBatch).toHaveBeenCalledTimes(2);

  // 页面隐藏时同样通知后端暂停倒计时。
  api.pauseTrashCountdown.mockClear();
  doc.visibilityState = "hidden";
  for (const listener of visibilityListeners) listener();
  await vi.advanceTimersByTimeAsync(2000);
  expect(api.pauseTrashCountdown).toHaveBeenCalledWith("batch-1");
  expect(api.tickTrashBatch).toHaveBeenCalledTimes(2);
});

it("页面隐藏期间保持剩余时间，恢复时采用后端剩余秒数而非重置 60 秒", async () => {
  vi.useFakeTimers();
  const { doc, visibilityListeners } = stubDocument();
  api.fetchStorageSnapshot.mockResolvedValue(makeSnapshot());
  getWindowActive.mockResolvedValue(true);
  api.tickTrashBatch.mockResolvedValue({ ...batch, remainingMs: 55_000 });

  const { useStorageStore } = await loadStore();
  useStorageStore.getState().init();
  await vi.advanceTimersByTimeAsync(0);
  api.tickTrashBatch.mockClear();

  doc.visibilityState = "hidden";
  for (const listener of visibilityListeners) listener();
  expect(api.pauseTrashCountdown).toHaveBeenCalledWith("batch-1");
  await vi.advanceTimersByTimeAsync(5000);
  expect(api.tickTrashBatch).not.toHaveBeenCalled();

  doc.visibilityState = "visible";
  for (const listener of visibilityListeners) listener();
  await vi.advanceTimersByTimeAsync(0);
  expect(api.tickTrashBatch).toHaveBeenCalledTimes(1);
  expect(useStorageStore.getState().batch?.remainingMs).toBe(55_000);
});

it("重复激活事件不会重复 tick，失焦后恢复只同步一次", async () => {
  vi.useFakeTimers();
  stubDocument();
  api.fetchStorageSnapshot.mockResolvedValue(makeSnapshot());
  getWindowActive.mockResolvedValue(true);
  api.tickTrashBatch.mockResolvedValue({ ...batch, remainingMs: 58_000 });

  const { useStorageStore } = await loadStore();
  useStorageStore.getState().init();
  await vi.advanceTimersByTimeAsync(0);
  const notifyActive = activeCallbacks.at(-1);
  api.tickTrashBatch.mockClear();

  notifyActive?.(true);
  notifyActive?.(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(api.tickTrashBatch).not.toHaveBeenCalled();

  notifyActive?.(false);
  notifyActive?.(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(api.tickTrashBatch).toHaveBeenCalledTimes(1);
  expect(useStorageStore.getState().batch?.remainingMs).toBe(58_000);
});

it("tick 在无批次时不请求，执行态不重复全量刷新，批次结束时清空并刷新", async () => {
  const { useStorageStore } = await loadStore();
  await useStorageStore.getState().tick();
  expect(api.tickTrashBatch).not.toHaveBeenCalled();

  patchStore(useStorageStore, { batch: { ...batch }, snapshot: makeSnapshot() });
  api.tickTrashBatch.mockResolvedValue({ ...batch, status: "executing" });
  await useStorageStore.getState().tick();
  expect(useStorageStore.getState().batch?.status).toBe("executing");
  expect(api.fetchStorageSnapshot).not.toHaveBeenCalled();

  api.fetchStorageSnapshot.mockResolvedValue(makeSnapshot({ batch: null }));
  api.tickTrashBatch.mockResolvedValue(null);
  await useStorageStore.getState().tick();
  expect(useStorageStore.getState().batch).toBeNull();
  expect(api.fetchStorageSnapshot).toHaveBeenCalledTimes(1);
});

it("重新核对录像后更新快照与批次状态", async () => {
  const { useStorageStore } = await loadStore();
  patchStore(useStorageStore, {
    snapshot: makeSnapshot(),
    batch: { ...batch },
    loading: false,
    error: null,
  });
  const reviewed = makeSnapshot({ batch: null });
  api.reviewStorageRecording.mockResolvedValue({
    resolved: true,
    reason: null,
    snapshot: reviewed,
  });

  const result = await useStorageStore.getState().reviewRecording("rec-1");

  expect(api.reviewStorageRecording).toHaveBeenCalledWith("rec-1");
  expect(result.resolved).toBe(true);
  expect(useStorageStore.getState().snapshot).toEqual(reviewed);
  expect(useStorageStore.getState().batch).toBeNull();
  expect(useStorageStore.getState().loading).toBe(false);
  expect(useStorageStore.getState().error).toBeNull();
});

it("切换启用自动清理时保留手动设置并更新快照", async () => {
  const { useStorageStore } = await loadStore();
  const manual = makeSnapshot({
    enabled: false,
    batch: null,
    global: {
      limitBytes: 5 * 1024 * 1024,
      occupiedBytes: 3 * 1024 * 1024,
      overBytes: 0,
      effectiveLimitBytes: 5 * 1024 * 1024,
    },
    rooms: [
      {
        id: "room-1",
        name: "保留房间",
        platform: "douyin",
        limitBytes: 2 * 1024 * 1024,
        occupiedBytes: 1024,
        overBytes: 0,
        effectiveLimitBytes: 2 * 1024 * 1024,
      },
    ],
    protected: [
      {
        recordingId: "protected-1",
        title: "保留录像",
        roomId: "room-1",
        roomName: "保留房间",
        sizeBytes: 1024,
        paths: ["/recordings/keep.mp4"],
        createdAt: "2026-12-22T00:00:00.000Z",
      },
    ],
  });
  patchStore(useStorageStore, {
    snapshot: manual,
    batch: null,
    loading: false,
    error: null,
    refreshing: false,
  });
  const enabledSnapshot = makeSnapshot({
    enabled: true,
    global: manual.global,
    rooms: manual.rooms,
    protected: manual.protected,
    results: manual.results,
  });
  let resolveEnabled: (value: StorageSnapshot) => void = () => {};
  api.updateStorageCleanupEnabled.mockReturnValue(
    new Promise<StorageSnapshot>((resolve) => { resolveEnabled = resolve; }),
  );

  const pending = useStorageStore.getState().setEnabled(true);
  expect(useStorageStore.getState().loading).toBe(true);
  resolveEnabled(enabledSnapshot);
  await pending;

  expect(api.updateStorageCleanupEnabled).toHaveBeenCalledWith(true);
  const state = useStorageStore.getState();
  expect(state.snapshot?.enabled).toBe(true);
  expect(state.snapshot?.global.limitBytes).toBe(manual.global.limitBytes);
  expect(state.snapshot?.rooms).toEqual(manual.rooms);
  expect(state.snapshot?.protected).toEqual(manual.protected);
  expect(state.batch?.id).toBe("batch-1");
  expect(state.loading).toBe(false);
  expect(state.error).toBeNull();
});

it("切换启用自动清理失败时保持原状态并显示错误", async () => {
  const { useStorageStore } = await loadStore();
  const disabled = makeSnapshot({ enabled: false, batch: null });
  patchStore(useStorageStore, { snapshot: disabled, batch: null, error: null });
  api.updateStorageCleanupEnabled.mockRejectedValue(new Error("启用失败"));

  await useStorageStore.getState().setEnabled(true);

  const state = useStorageStore.getState();
  expect(state.snapshot).toEqual(disabled);
  expect(state.snapshot?.enabled).toBe(false);
  expect(state.batch).toBeNull();
  expect(state.error).toBe("启用失败");
  expect(state.loading).toBe(false);
});

it("立即检查只刷新占用与快照，不切换开关或创建批次", async () => {
  const { useStorageStore } = await loadStore();
  const initial = makeSnapshot({
    enabled: false,
    batch: null,
    occupancy: {
      heldBytes: 0,
      completedBytes: 0,
      recordingBytes: 0,
      unavailableBytes: 0,
      unmanagedBytes: 0,
      unmanagedFiles: 0,
      pendingTrashBytes: 0,
      files: 0,
    },
  });
  const checked = makeSnapshot({
    enabled: false,
    batch: null,
    occupancy: {
      heldBytes: 2048,
      completedBytes: 1536,
      recordingBytes: 512,
      unavailableBytes: 0,
      unmanagedBytes: 0,
      unmanagedFiles: 0,
      pendingTrashBytes: 0,
      files: 2,
    },
  });
  patchStore(useStorageStore, { snapshot: initial, batch: null });
  api.checkStorageNow.mockResolvedValue(checked);

  const result = await useStorageStore.getState().checkNow();

  expect(result).toEqual(checked);
  expect(api.checkStorageNow).toHaveBeenCalledTimes(1);
  expect(api.updateStorageCleanupEnabled).not.toHaveBeenCalled();
  expect(api.executeTrashBatchNow).not.toHaveBeenCalled();
  const state = useStorageStore.getState();
  expect(state.snapshot).toEqual(checked);
  expect(state.snapshot?.enabled).toBe(false);
  expect(state.batch).toBeNull();
  expect(state.error).toBeNull();
  expect(state.loading).toBe(false);
});

it("立即检查失败时显示错误并保持原快照", async () => {
  const { useStorageStore } = await loadStore();
  const initial = makeSnapshot({ enabled: false, batch: null });
  patchStore(useStorageStore, { snapshot: initial, batch: null, error: null });
  api.checkStorageNow.mockRejectedValue(new Error("检查服务不可用"));

  await expect(useStorageStore.getState().checkNow()).rejects.toThrow(
    "检查服务不可用",
  );

  const state = useStorageStore.getState();
  expect(state.snapshot).toEqual(initial);
  expect(state.error).toBe("检查服务不可用");
  expect(state.loading).toBe(false);
});

it("立即执行当前待处理批次并进入执行态，重复调用不二次请求", async () => {
  const { useStorageStore } = await loadStore();
  const executing = { ...batch, status: "executing" };
  patchStore(useStorageStore, {
    batch: { ...batch },
    snapshot: makeSnapshot({ batch: { ...batch } }),
    executingNow: false,
    error: null,
    refreshing: false,
  });
  let resolveExecute: (value: StorageBatch) => void = () => {};
  api.executeTrashBatchNow.mockReturnValue(
    new Promise<StorageBatch>((resolve) => { resolveExecute = resolve; }),
  );
  api.fetchStorageSnapshot.mockResolvedValue(
    makeSnapshot({ batch: executing }),
  );

  const first = useStorageStore.getState().executeNow();
  const second = useStorageStore.getState().executeNow();
  await second;
  expect(api.executeTrashBatchNow).toHaveBeenCalledTimes(1);
  expect(useStorageStore.getState().executingNow).toBe(true);

  resolveExecute(executing);
  await first;
  expect(api.executeTrashBatchNow).toHaveBeenCalledWith("batch-1");
  expect(useStorageStore.getState().batch?.status).toBe("executing");
  expect(useStorageStore.getState().executingNow).toBe(false);
  await vi.waitFor(() => expect(api.fetchStorageSnapshot).toHaveBeenCalled());
});

it("立即执行在非 pending 状态跳过，失败时刷新并保留错误提示", async () => {
  const { useStorageStore } = await loadStore();
  patchStore(useStorageStore, {
    batch: { ...batch, status: "executing" },
    executingNow: false,
    error: null,
    refreshing: false,
  });
  await useStorageStore.getState().executeNow();
  expect(api.executeTrashBatchNow).not.toHaveBeenCalled();

  patchStore(useStorageStore, {
    batch: { ...batch },
    snapshot: makeSnapshot(),
    executingNow: false,
    error: null,
    refreshing: false,
  });
  api.executeTrashBatchNow.mockRejectedValue(new Error("立即执行失败"));
  api.fetchStorageSnapshot.mockResolvedValue(makeSnapshot());

  await useStorageStore.getState().executeNow();

  expect(api.fetchStorageSnapshot).toHaveBeenCalled();
  expect(useStorageStore.getState().error).toBe("立即执行失败");
  expect(useStorageStore.getState().executingNow).toBe(false);
  expect(useStorageStore.getState().batch?.id).toBe("batch-1");
});

it("移除单条录像后更新批次或清空并刷新，失败时显示错误", async () => {
  const { useStorageStore } = await loadStore();
  const emptied = { ...batch, items: [] };
  patchStore(useStorageStore, { batch: { ...batch }, error: null });
  api.removeBatchItem.mockResolvedValue(emptied);
  api.fetchStorageSnapshot.mockResolvedValue(makeSnapshot({ batch: emptied }));

  await useStorageStore.getState().removeItem("rec-1");
  expect(api.removeBatchItem).toHaveBeenCalledWith("batch-1", "rec-1");
  expect(useStorageStore.getState().batch?.items).toEqual([]);
  expect(api.fetchStorageSnapshot).toHaveBeenCalled();

  api.removeBatchItem.mockRejectedValue(new Error("移除录像失败"));
  await useStorageStore.getState().removeItem("rec-1");
  expect(useStorageStore.getState().error).toBe("移除录像失败");
});

it("无活动批次时移除待清理录像会生成保护并应用新快照", async () => {
  const { useStorageStore } = await loadStore();
  const previewSnapshot = makeSnapshot({ paused: true, batch: null, preview: [] });
  patchStore(useStorageStore, {
    batch: null,
    snapshot: makeSnapshot({
      paused: true,
      batch: null,
      preview: [batch.items[0]!],
    }),
    error: null,
  });
  api.removePendingStorageCandidate.mockResolvedValue(previewSnapshot);

  await useStorageStore.getState().removeItem("rec-1");
  expect(api.removePendingStorageCandidate).toHaveBeenCalledWith("rec-1");
  expect(useStorageStore.getState().snapshot).toEqual(previewSnapshot);
  expect(useStorageStore.getState().error).toBeNull();

  api.removePendingStorageCandidate.mockRejectedValue(
    new Error("移除录像失败"),
  );
  await useStorageStore.getState().removeItem("rec-1");
  expect(useStorageStore.getState().error).toBe("移除录像失败");
});

it("取消并暂停会应用暂停快照，失败时停留原批次并刷新", async () => {
  const { useStorageStore } = await loadStore();
  const paused = makeSnapshot({ paused: true, batch: null });
  patchStore(useStorageStore, { batch: { ...batch }, snapshot: makeSnapshot() });
  api.cancelTrashBatch.mockResolvedValue({ batch: null, snapshot: paused });

  await useStorageStore.getState().cancelAndPause();

  expect(api.cancelTrashBatch).toHaveBeenCalledWith("batch-1");
  expect(useStorageStore.getState().batch).toBeNull();
  expect(useStorageStore.getState().snapshot).toEqual(paused);
  expect(useStorageStore.getState().error).toBeNull();

  patchStore(useStorageStore, {
    batch: { ...batch },
    snapshot: makeSnapshot(),
    error: null,
  });
  api.cancelTrashBatch.mockRejectedValue(new Error("取消失败"));
  api.fetchStorageSnapshot.mockResolvedValue(makeSnapshot());
  await useStorageStore.getState().cancelAndPause();
  expect(useStorageStore.getState().error).toBe("取消失败");
  expect(useStorageStore.getState().batch?.id).toBe("batch-1");
  expect(api.fetchStorageSnapshot).toHaveBeenCalled();
});

it("刷新进行中时复用进行中的请求，避免并发重复拉取", async () => {
  const { useStorageStore } = await loadStore();
  let resolveSnapshot: (value: StorageSnapshot) => void = () => {};
  api.fetchStorageSnapshot.mockReturnValue(
    new Promise<StorageSnapshot>((resolve) => { resolveSnapshot = resolve; }),
  );

  const first = useStorageStore.getState().refresh();
  const second = useStorageStore.getState().refresh();
  expect(api.fetchStorageSnapshot).toHaveBeenCalledTimes(1);
  await second;
  resolveSnapshot(makeSnapshot());
  await first;
  expect(useStorageStore.getState().snapshot?.enabled).toBe(true);
  expect(useStorageStore.getState().refreshing).toBe(false);
});

it("storage:updated 事件在 150ms 内合并刷新", async () => {
  vi.useFakeTimers();
  const { useStorageStore, refreshStorageFromEvent } = await loadStore();
  patchStore(useStorageStore, { started: false });
  api.fetchTrashBatch.mockResolvedValue(null);

  refreshStorageFromEvent();
  refreshStorageFromEvent();
  await vi.advanceTimersByTimeAsync(149);
  expect(api.fetchTrashBatch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(api.fetchTrashBatch).toHaveBeenCalledTimes(1);
});

it("storage:updated 事件在面板已初始化时刷新完整快照", async () => {
  vi.useFakeTimers();
  const { useStorageStore, refreshStorageFromEvent } = await loadStore();
  patchStore(useStorageStore, { started: true, refreshing: false });
  api.fetchStorageSnapshot.mockResolvedValue(makeSnapshot());

  refreshStorageFromEvent();
  refreshStorageFromEvent();
  await vi.advanceTimersByTimeAsync(150);
  expect(api.fetchStorageSnapshot).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(useStorageStore.getState().snapshot?.enabled).toBe(true);
});

it("轻量倒计时复用列表，并忽略迟到的旧批次响应", async () => {
  const { useStorageStore } = await loadStore();
  const initial = { ...batch, revision: 3 };
  patchStore(useStorageStore, { batch: initial, snapshot: makeSnapshot({ batch: initial }) });
  const tick = { id: batch.id, revision: 3, status: "pending", remainingMs: 58000 };
  api.tickTrashBatch.mockResolvedValueOnce(tick);
  await useStorageStore.getState().tick();
  expect(api.tickTrashBatch).toHaveBeenCalledWith(batch.id, 3);
  expect(useStorageStore.getState().batch?.items).toBe(initial.items);
  expect(useStorageStore.getState().batch?.remainingMs).toBe(58000);
  let resolve!: (tick: unknown) => void;
  api.tickTrashBatch.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  const pending = useStorageStore.getState().tick();
  await useStorageStore.getState().tick();
  expect(api.tickTrashBatch).toHaveBeenCalledTimes(2);
  const updated = { ...batch, revision: 4, items: [] };
  useStorageStore.getState().applySnapshot(makeSnapshot({ batch: updated }));
  resolve(tick);
  await pending;
  expect(useStorageStore.getState().batch).toEqual(updated);
});
