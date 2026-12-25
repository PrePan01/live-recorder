import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../../../src/api/server.js";
import { DEFAULT_SETTINGS } from "../../../src/config/defaults.js";
import { FakeClock } from "../../../src/core/clock.js";
import { buildServices, type Services } from "../../../src/core/services.js";
import type {
  NativeTrash,
  TrashMoveRequest,
  TrashMoveResult,
} from "../../../src/storage/native-trash.js";

export const MB = 1024 * 1024;
export const GB = 1024 * MB;
export const HOST = { host: "127.0.0.1:43120" } as const;
export const START = "2026-08-28T00:00:00.000Z";

export interface FakeFailure {
  status?: TrashMoveResult["status"];
  reason?: string;
  trashPath?: string;
}

export class FakeTrash implements NativeTrash {
  moved: TrashMoveRequest[] = [];
  calls: TrashMoveRequest[][] = [];
  targets = new Map<string, string>();
  failPaths = new Set<string>();
  failReasons = new Map<string, string>();
  failures = new Map<string, FakeFailure>();
  unavailable: string | null = null;
  availabilityCalls = 0;

  constructor(private readonly root: string) {}

  async availability() {
    this.availabilityCalls += 1;
    return this.unavailable
      ? { available: false, reason: this.unavailable }
      : { available: true };
  }

  async move(files: TrashMoveRequest[]): Promise<TrashMoveResult[]> {
    this.calls.push(files.map((file) => ({ ...file })));
    const results: TrashMoveResult[] = [];
    for (const file of files) {
      const failure = this.failures.get(file.path);
      if (failure && failure.status !== "moved") {
        results.push({
          path: file.path,
          status: failure.status ?? "failed",
          ...(failure.trashPath ? { trashPath: failure.trashPath } : {}),
          ...(failure.reason ? { reason: failure.reason } : {}),
        });
        continue;
      }
      if (this.failPaths.has(file.path)) {
        results.push({
          path: file.path,
          status: "failed",
          reason: this.failReasons.get(file.path) ?? "模拟失败",
        });
        continue;
      }
      const target = path.join(
        this.root,
        "fake-trash",
        path.basename(file.path) + "-" + this.moved.length,
      );
      await mkdir(path.dirname(target), { recursive: true });
      await rename(file.path, target);
      this.moved.push(file);
      this.targets.set(file.path, target);
      results.push({
        path: file.path,
        status: "moved",
        trashPath: failure?.trashPath ?? target,
      });
    }
    return results;
  }
}

export interface StorageFixture {
  temporary: string;
  directory: string;
  dbPath: string;
  clock: FakeClock;
  services: Services;
  app: ReturnType<typeof buildApp>["app"];
  trash: FakeTrash;
  roomId: string;
  roomName: string;
  makeRecording: (
    name: string,
    sizeMb: number,
    startedAt: string,
    endedAt: string,
    options?: {
      roomId?: string;
      roomName?: string;
      primary?: boolean;
      title?: string;
    },
  ) => Promise<{ id: string; file: string; size: number }>;
  addDerivedFile: (
    recordingId: string,
    name: string,
    sizeMb: number,
  ) => Promise<{ file: string; size: number }>;
  tickUntilDone: (batchId: string) => Promise<void>;
  close: () => Promise<void>;
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("等待条件超时");
}

export function insertClipJob(
  services: Services,
  recordingId: string,
  state: "queued" | "running" | "cancelling" | "done" | "failed" | "cancelled" | "interrupted",
  id = "clip-" + state,
): void {
  services.db
    .prepare(
      `INSERT OR REPLACE INTO clip_queue
        (id, recording_id, start_second, end_second, file_name, encode_policy, state, sort_order, created_at, batch_id)
       VALUES (?, ?, 0, 10, 'clip.mp4', '{"encodingMode":"auto"}', ?, 1, ?, ?)`,
    )
    .run(id, recordingId, state, START, "batch-" + id);
}

export async function createStorageFixture(options: {
  fileBacked?: boolean;
  clock?: FakeClock;
} = {}): Promise<StorageFixture> {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "storage-cleanup-suite-"));
  const directory = path.join(temporary, "recordings");
  await mkdir(directory, { recursive: true });
  const clock = options.clock ?? new FakeClock(new Date(START).getTime());
  const dbPath = options.fileBacked
    ? path.join(temporary, "storage-cleanup.sqlite")
    : ":memory:";
  const trash = new FakeTrash(temporary);
  const services = buildServices({ dbPath, clock });
  services.settings.save({
    ...structuredClone(DEFAULT_SETTINGS),
    recordingDirectory: directory,
  });
  services.storageCleanup.setNative(trash);
  const { app } = buildApp(services);
  const roomName = "测试直播间";
  const roomId = services.rooms.create({
    platform: "bilibili",
    url: "https://live.bilibili.com/1234",
    displayName: roomName,
  }).id;

  const makeRecording: StorageFixture["makeRecording"] = async (
    name,
    sizeMb,
    startedAt,
    endedAt,
    opts = {},
  ) => {
    const targetRoomId = opts.roomId ?? roomId;
    const targetRoomName = opts.roomName ?? roomName;
    const file = path.join(directory, name);
    const size = Math.round(sizeMb * MB);
    await writeFile(file, Buffer.alloc(size, 1));
    const row = services.recordings.create({
      roomId: targetRoomId,
      roomName: targetRoomName,
      platform: "bilibili",
      streamSessionId: null,
      streamTitle: opts.title ?? name,
    });
    services.recordings.update(row.id, {
      state: "completed",
      filePath: opts.primary === false ? null : file,
      fileSizeBytes: size,
      startedAt,
      endedAt,
    });
    await services.recordingFiles.settle(row.id);
    return { id: row.id, file, size };
  };

  const addDerivedFile: StorageFixture["addDerivedFile"] = async (
    recordingId,
    name,
    sizeMb,
  ) => {
    const file = path.join(directory, name);
    const size = Math.round(sizeMb * MB);
    await writeFile(file, Buffer.alloc(size, 2));
    await services.recordingFiles.trackVideoFile(recordingId, file, "derived");
    return { file, size };
  };

  const tickUntilDone: StorageFixture["tickUntilDone"] = async (batchId) => {
    let batch = await services.storageCleanup.tick(batchId);
    for (let i = 0; i < 61 && batch && batch.status === "pending"; i += 1) {
      clock.advance(1000);
      batch = await services.storageCleanup.tick(batchId);
    }
    await waitFor(() => {
      const row = services.db
        .prepare("SELECT status FROM storage_trash_batches WHERE id=?")
        .get(batchId) as { status: string } | undefined;
      // A batch can also end cancelled (policy changed, disabled, dismissed).
      return !row || row.status !== "pending" && row.status !== "executing";
    });
  };

  const close = async () => {
    await app.close().catch(() => undefined);
    await rm(temporary, { recursive: true, force: true });
  };

  return {
    temporary,
    directory,
    dbPath,
    clock,
    services,
    app,
    trash,
    roomId,
    roomName,
    makeRecording,
    addDerivedFile,
    tickUntilDone,
    close,
  };
}
