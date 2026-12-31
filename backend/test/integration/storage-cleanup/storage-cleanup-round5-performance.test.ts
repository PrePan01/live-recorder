import { confirmGlobalLimit, confirmRoomLimit } from "./storage-cleanup-confirm.js";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  batchRoomOrder,
  firstNeededBatchId,
  selectQuotaEntries,
  sortBatchPriority,
} from "../../../src/storage/cleanup/storage-cleanup-plan.js";
import type { BatchItemRow } from "../../../src/storage/cleanup/storage-cleanup-types.js";
import {
  MB,
  createStorageFixture,
  waitFor,
  type StorageFixture,
} from "./storage-cleanup-suite.js";

const fixtures: StorageFixture[] = [];

async function fixture() {
  const created = await createStorageFixture();
  fixtures.push(created);
  return created;
}

async function idle(f: StorageFixture) {
  await waitFor(() => !f.services.storageCleanup.busy);
}

async function waitBatchCompleted(f: StorageFixture, batchId: string) {
  await waitFor(() => {
    const row = f.services.db
      .prepare("SELECT status FROM storage_trash_batches WHERE id=?")
      .get(batchId) as { status: string } | undefined;
    return row?.status === "completed";
  });
}

afterEach(async () => {
  for (const item of fixtures.splice(0).reverse()) await item.close();
});

describe("大规模清理性能回归", () => {
  it("同一大目录存在大量文件时，移动批次不再逐条重读整个目录", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const total = 80;
    const base = Date.parse("2026-08-01T00:00:00.000Z");
    const made: Array<{ id: string; file: string }> = [];
    for (let i = 0; i < total; i += 1) {
      const started = new Date(base + i * 2000).toISOString();
      const ended = new Date(base + i * 2000 + 1000).toISOString();
      made.push(
        await f.makeRecording(
          `bulk-${String(i).padStart(3, "0")}.flv`,
          0.01,
          started,
          ended,
        ),
      );
    }
    // Large unrelated population in the same directory (above the bounded
    // exact-verification threshold, like a real multi-thousand-file folder).
    for (let start = 0; start < 400; start += 50) {
      await Promise.all(
        Array.from({ length: 50 }, (_, offset) =>
          writeFile(
            path.join(f.directory, `extra-${start + offset}.bin`),
            "x",
          ),
        ),
      );
    }
    await confirmGlobalLimit(f.services.storageCleanup, 1);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items).toHaveLength(total);

    const internal = f.services.storageCleanup as unknown as {
      occupancyService: {
        collect: (...args: unknown[]) => Promise<unknown>;
        readDirectorySnapshot: (dir: string) => Promise<unknown>;
      };
    };
    const occupancy = internal.occupancyService as unknown as {
      collect: (...args: unknown[]) => Promise<unknown>;
      readDirectorySnapshot: (dir: string) => Promise<unknown>;
    };
    let snapshotReads = 0;
    const originalReadSnapshot = occupancy.readDirectorySnapshot.bind(occupancy);
    occupancy.readDirectorySnapshot = async (dir: string) => {
      snapshotReads += 1;
      return originalReadSnapshot(dir);
    };
    let collectCalls = 0;
    const originalCollect = occupancy.collect.bind(occupancy);
    occupancy.collect = async (...args: unknown[]) => {
      collectCalls += 1;
      return originalCollect(...args);
    };

    await f.services.storageCleanup.executeBatchNow(batch!.id);
    await idle(f);
    await waitBatchCompleted(f, batch!.id);

    expect(f.trash.moved).toHaveLength(total);
    expect(f.trash.moved.map((item) => item.path)).toEqual(
      made.map((item) => item.file),
    );
    // Only the consistency snapshots before/after the initial collect read the
    // directory; none of the 80 moves re-enumerate it.
    expect(snapshotReads).toBeLessThanOrEqual(3);
    expect(collectCalls).toBeLessThanOrEqual(3);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(0);
  });

  it("watchFresh 并发检查大量录像目录而不是逐目录串行等待", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const dirs = 40;
    const base = Date.parse("2026-08-01T00:00:00.000Z");
    for (let i = 0; i < dirs; i += 1) {
      const dirName = `watch-${String(i).padStart(2, "0")}`;
      await mkdir(path.join(f.directory, dirName), { recursive: true });
      await f.makeRecording(
        `${dirName}/r.flv`,
        0.002,
        new Date(base + i * 2000).toISOString(),
        new Date(base + i * 2000 + 1000).toISOString(),
      );
    }
    const occupancy = (
      f.services.storageCleanup as unknown as {
        occupancyService: {
          collect: (...args: unknown[]) => Promise<unknown>;
          createWatch: (state: unknown) => Promise<{
            directories: Map<string, unknown>;
          } | null>;
          watchFresh: (watch: unknown) => Promise<boolean>;
          directorySignature: (dir: string) => Promise<string>;
        };
      }
    ).occupancyService;
    const state = await occupancy.collect();
    const watch = await occupancy.createWatch(state);
    expect(watch?.directories.size).toBe(dirs);

    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const originalSignature = occupancy.directorySignature.bind(occupancy);
    occupancy.directorySignature = async (dir: string) => {
      calls += 1;
      active += 1;
      if (active > maxActive) maxActive = active;
      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return await originalSignature(dir);
      } finally {
        active -= 1;
      }
    };

    expect(await occupancy.watchFresh(watch)).toBe(true);
    expect(calls).toBe(dirs);
    expect(maxActive).toBeGreaterThan(1);
  });

  it("多目录大批次执行保持最早优先顺序且占用统计次数受控", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const total = 30;
    const base = Date.parse("2026-08-01T00:00:00.000Z");
    const made: Array<{ id: string; file: string }> = [];
    for (let i = 0; i < total; i += 1) {
      const dirName = `many-${String(i).padStart(2, "0")}`;
      await mkdir(path.join(f.directory, dirName), { recursive: true });
      made.push(
        await f.makeRecording(
          `${dirName}/r.flv`,
          0.002,
          new Date(base + i * 2000).toISOString(),
          new Date(base + i * 2000 + 1000).toISOString(),
        ),
      );
    }
    await confirmGlobalLimit(f.services.storageCleanup, 1);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items).toHaveLength(total);

    const occupancy = (
      f.services.storageCleanup as unknown as {
        occupancyService: { collect: (...args: unknown[]) => Promise<unknown> };
      }
    ).occupancyService;
    let collectCalls = 0;
    const originalCollect = occupancy.collect.bind(occupancy);
    occupancy.collect = async (...args: unknown[]) => {
      collectCalls += 1;
      return originalCollect(...args);
    };

    await f.services.storageCleanup.executeBatchNow(batch!.id);
    await idle(f);
    await waitBatchCompleted(f, batch!.id);

    expect(f.trash.moved).toHaveLength(total);
    expect(f.trash.moved.map((item) => item.path)).toEqual(
      made.map((item) => item.file),
    );
    expect(collectCalls).toBeLessThanOrEqual(3);
  });

  it("增量首项选择与完整额度重选的首项一致（300 条随机规模）", () => {
    let seed = 20261224;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const items = Array.from({ length: 300 }, (_, index) => {
      return {
        recording_id: `rec-${String(index).padStart(3, "0")}`,
        room_id: `room-${index % 5}`,
      } as unknown as BatchItemRow;
    });
    const endedAt = new Map(
      items.map((item) => [
        item.recording_id,
        new Date(
          Date.UTC(2026, 0, 1, 0, 0, Math.floor(random() * 10_000)),
        ).toISOString(),
      ]),
    );
    const size = new Map(
      items.map((item) => [
        item.recording_id,
        Math.floor(random() * 6) * Math.round(0.25 * MB),
      ]),
    );
    const roomIds = batchRoomOrder(items);
    const roomLimits = new Map([
      [roomIds[0]!, 2 * MB],
      [roomIds[1]!, 0],
      [roomIds[2]!, 3 * MB],
      [roomIds[3]!, 0],
      [roomIds[4]!, 1 * MB],
    ]);
    const globalLimit = 4 * MB;
    const heldByRecording = new Map(size);
    const heldByRoom = new Map<string, number>();
    let globalHeld = 0;
    for (const item of items) {
      const bytes = size.get(item.recording_id) ?? 0;
      globalHeld += bytes;
      heldByRoom.set(
        item.room_id,
        (heldByRoom.get(item.room_id) ?? 0) + bytes,
      );
    }
    let remaining = [...items];
    let sorted = sortBatchPriority(remaining, (id) => endedAt.get(id));
    let roomQueues = new Map<string, BatchItemRow[]>();
    for (const item of sorted) {
      const queue = roomQueues.get(item.room_id);
      if (queue) queue.push(item);
      else roomQueues.set(item.room_id, [item]);
    }
    let selectedCount = 0;
    for (let step = 0; step < items.length; step += 1) {
      const full = selectQuotaEntries({
        entries: sortBatchPriority(remaining, (id) => endedAt.get(id)).map(
          (item) => ({
            id: item.recording_id,
            roomId: item.room_id,
            sizeBytes: heldByRecording.get(item.recording_id) ?? 0,
            value: item,
          }),
        ),
        roomIds,
        heldByRoom,
        globalHeld,
        roomLimit: (roomId) => roomLimits.get(roomId) ?? 0,
        globalLimit,
      });
      const expected = full.selected[0]?.entry.id ?? null;
      const actual = firstNeededBatchId({
        items: sorted,
        roomIds,
        roomQueues,
        globalHeld,
        heldByRoom,
        heldByRecording,
        globalLimit,
        roomLimit: (roomId) => roomLimits.get(roomId) ?? 0,
      });
      expect(actual).toBe(expected);
      if (actual === null) break;
      selectedCount += 1;
      const bytes = heldByRecording.get(actual) ?? 0;
      globalHeld = Math.max(0, globalHeld - bytes);
      const item = remaining.find(
        (entry) => entry.recording_id === actual,
      )!;
      heldByRoom.set(
        item.room_id,
        Math.max(0, (heldByRoom.get(item.room_id) ?? 0) - bytes),
      );
      heldByRecording.set(actual, 0);
      remaining = remaining.filter(
        (entry) => entry.recording_id !== actual,
      );
      sorted = sorted.filter((entry) => entry.recording_id !== actual);
      const queue = roomQueues.get(item.room_id);
      if (queue) {
        const next = queue.filter((entry) => entry.recording_id !== actual);
        roomQueues.set(item.room_id, next);
      }
    }
    expect(selectedCount).toBeGreaterThan(0);
  });

  it("完整占用统计按卷根缓存历史 trashed/missing 行的卷身份检测", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "vol-cache.flv",
      1,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const now = f.clock.iso();
    const insert = f.services.db.prepare(
      `INSERT INTO recording_video_files
        (recording_id,path,role,fingerprint,size_bytes,volume_root,volume_id,state,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)`,
    );
    const rows: Array<[string, string]> = [
      ["/Volumes/PerfDiskA/a.flv", "trashed"],
      ["/Volumes/PerfDiskA/b.flv", "missing"],
      ["/Volumes/PerfDiskA/c.flv", "trashed"],
      ["/Volumes/PerfDiskB/d.flv", "missing"],
      ["/Volumes/PerfDiskB/e.flv", "trashed"],
    ];
    for (const [filePath, state] of rows) {
      const root = filePath.startsWith("/Volumes/PerfDiskA/")
        ? "/Volumes/PerfDiskA"
        : "/Volumes/PerfDiskB";
      insert.run(
        rec.id,
        filePath,
        "derived",
        "file:1:2:3:4",
        MB,
        root,
        "vol-" + root.slice(-1),
        state,
        now,
      );
    }
    const occupancy = (
      f.services.storageCleanup as unknown as {
        occupancyService: {
          inspect: (root: string) => Promise<{ state: "online"; id?: string }>;
        };
      }
    ).occupancyService;
    const calls: string[] = [];
    occupancy.inspect = async (root: string) => {
      calls.push(root);
      return { state: "online", id: "vol-" + root.slice(-1) };
    };

    await f.services.storageCleanup.snapshot();
    expect(calls).toHaveLength(2);
    expect([...calls].sort()).toEqual([
      "/Volumes/PerfDiskA",
      "/Volumes/PerfDiskB",
    ]);
    await f.services.storageCleanup.snapshot();
    expect(calls).toHaveLength(4);
  });
});
