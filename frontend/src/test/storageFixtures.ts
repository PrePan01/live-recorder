import type {
  StorageBatch,
  StorageBatchItem,
  StorageResult,
  StorageRoom,
  StorageSnapshot,
} from "../api/storage";

export const MB = 1024 * 1024;
export const GB = 1024 * MB;

export function makeBatchItem(
  overrides: Partial<StorageBatchItem> = {},
): StorageBatchItem {
  const files = overrides.files ?? [
    {
      path: "/recordings/one.mp4",
      role: "video",
      sizeBytes: MB,
      createdAt: "2026-12-22T10:00:00.000Z",
    },
  ];
  return {
    recordingId: "rec-1",
    roomId: "room-1",
    roomName: "测试直播间",
    title: "测试录像",
    hitScope: "global",
    sizeBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
    primaryPath: files[0]?.path ?? "/recordings/one.mp4",
    fileCreatedAt: "2026-12-22T10:00:00.000Z",
    startedAt: "2026-12-22T09:00:00.000Z",
    files,
    ...overrides,
  };
}

export function makeBatch(overrides: Partial<StorageBatch> = {}): StorageBatch {
  return {
    id: "batch-1",
    status: "pending",
    createdAt: "2026-12-23T00:00:00.000Z",
    remainingMs: 60_000,
    totalFiles: 1,
    totalBytes: 1024,
    items: [],
    reason: null,
    ...overrides,
  };
}

export function makeResult(
  overrides: Partial<StorageResult> = {},
): StorageResult {
  return {
    id: "result-1",
    recordingId: "rec-1",
    roomId: "room-1",
    recordingTitle: "测试录像",
    roomName: "测试直播间",
    fileNames: ["one.mp4"],
    status: "trashed",
    movedFiles: 1,
    totalFiles: 1,
    movedBytes: MB,
    reason: null,
    createdAt: "2026-12-22T10:00:00.000Z",
    ...overrides,
  };
}

export function makeRoom(overrides: Partial<StorageRoom> = {}): StorageRoom {
  return {
    id: "room-1",
    name: "测试直播间",
    platform: "douyin",
    limitBytes: 2 * GB,
    occupiedBytes: 100 * MB,
    overBytes: 0,
    effectiveLimitBytes: 2 * GB,
    ...overrides,
  };
}

export function makeSnapshot(
  overrides: Partial<StorageSnapshot> = {},
): StorageSnapshot {
  return {
    enabled: true,
    paused: false,
    pausedReason: null,
    native: { available: true },
    occupancy: {
      heldBytes: 1.5 * MB,
      completedBytes: 1 * MB,
      recordingBytes: 0.5 * MB,
      unavailableBytes: 0,
      unmanagedBytes: 0,
      unmanagedFiles: 0,
      pendingTrashBytes: 0,
      files: 3,
    },
    global: {
      limitBytes: 0,
      occupiedBytes: 1.5 * MB,
      overBytes: 0,
      effectiveLimitBytes: 0,
    },
    rooms: [],
    protected: [],
    pendingReview: [],
    results: [],
    batch: null,
    uncleanable: [],
    blocked: [],
    lastReason: null,
    ...overrides,
  };
}
