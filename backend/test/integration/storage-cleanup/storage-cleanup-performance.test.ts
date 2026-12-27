import { confirmGlobalLimit, confirmRoomLimit } from "./storage-cleanup-confirm.js";
import { writeFileSync } from "node:fs";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { createStorageFixture, MB, type StorageFixture } from "./storage-cleanup-suite.js";

const fixtures: StorageFixture[] = [];

afterEach(async () => {
  for (const item of fixtures.splice(0).reverse()) await item.close();
}, 60_000);

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)]!;
}

async function seedBulk(f: StorageFixture) {
  const recordingCount = 5000;
  const filesPerRecording = 2;
  const fileSize = 1024;
  const bulkDirectory = path.join(f.directory, "bulk");
  await mkdir(bulkDirectory, { recursive: true });

  const paths: string[] = [];
  for (let i = 0; i < recordingCount; i += 1) {
    const id = "bulk-rec-" + String(i).padStart(5, "0");
    paths.push(path.join(bulkDirectory, id + ".mp4"));
    paths.push(path.join(bulkDirectory, id + "-derived.mp4"));
  }
  const payload = Buffer.alloc(fileSize, 1);
  const fingerprints = new Map<string, string>();
  for (let start = 0; start < paths.length; start += 200) {
    const chunk = paths.slice(start, start + 200);
    await Promise.all(chunk.map((file) => writeFile(file, payload)));
    const stats = await Promise.all(
      chunk.map((file) => lstat(file, { bigint: true })),
    );
    chunk.forEach((file, index) => {
      const info = stats[index]!;
      fingerprints.set(
        file,
        ["file", info.ino, info.birthtimeNs, info.mtimeNs, info.size].join(":"),
      );
    });
  }

  const baseMs = Date.parse("2026-08-01T00:00:00.000Z");
  const updatedAt = "2026-08-28T00:00:00.000Z";
  const insertRecording = f.services.db.prepare(
    `INSERT INTO recordings
      (id, room_id, platform, stream_session_id, stream_title, state, started_at, ended_at, file_path, file_size_bytes, room_name, created_at)
     VALUES (?, ?, 'bilibili', NULL, ?, 'completed', ?, ?, ?, ?, ?, ?)`,
  );
  const insertFile = f.services.db.prepare(
    `INSERT INTO recording_video_files
      (recording_id, path, role, fingerprint, size_bytes, volume_root, volume_id, state, moved_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '', NULL, 'present', NULL, ?)`,
  );
  const insertResult = f.services.db.prepare(
    `INSERT INTO storage_cleanup_results
      (id, batch_id, recording_id, room_id, status, moved_files, total_files, moved_bytes, reason, recording_title, room_name, file_names, created_at)
     VALUES (?, NULL, NULL, NULL, 'trashed', 1, 1, ?, NULL, ?, ?, ?, ?)`,
  );
  f.services.db.transaction(() => {
    for (let i = 0; i < recordingCount; i += 1) {
      const id = "bulk-rec-" + String(i).padStart(5, "0");
      const primary = path.join(bulkDirectory, id + ".mp4");
      const derived = path.join(bulkDirectory, id + "-derived.mp4");
      const ended = new Date(baseMs + i * 1000).toISOString();
      const started = new Date(baseMs + i * 1000 - 3600_000).toISOString();
      insertRecording.run(
        id,
        f.roomId,
        "录像 " + i,
        started,
        ended,
        primary,
        fileSize,
        f.roomName,
        started,
      );
      insertFile.run(id, primary, "primary", fingerprints.get(primary)!, fileSize, updatedAt);
      insertFile.run(id, derived, "derived", fingerprints.get(derived)!, fileSize, updatedAt);
    }
    for (let i = 0; i < 100; i += 1) {
      insertResult.run(
        "perf-result-" + String(i).padStart(3, "0"),
        fileSize,
        "历史结果 " + i,
        f.roomName,
        JSON.stringify([f.roomName + "-" + i + ".mp4"]),
        new Date(baseMs + i * 1000).toISOString(),
      );
    }
  })();

  return {
    recordingCount,
    manifestCount: recordingCount * filesPerRecording,
    fileSize,
    totalBytes: recordingCount * filesPerRecording * fileSize,
  };
}

describe("G4 性能与规模基准", () => {
  it(
    "5k 录像 / 10k 清单 / 100 条结果 / 1000 文件批次规划与 100 次事件",
    async () => {
      const f = await createStorageFixture();
      fixtures.push(f);
      const bulk = await seedBulk(f);
      await f.services.storageCleanup.setEnabled(true);

      const snapshotTimes: number[] = [];
      let snapshotResult: Awaited<ReturnType<typeof f.services.storageCleanup.snapshot>> | null = null;
      for (let i = 0; i < 5; i += 1) {
        const started = performance.now();
        snapshotResult = await f.services.storageCleanup.snapshot();
        snapshotTimes.push(performance.now() - started);
      }
      expect(snapshotResult?.occupancy.files).toBe(bulk.manifestCount);
      expect(snapshotResult?.occupancy.heldBytes).toBe(bulk.totalBytes);
      expect(snapshotResult?.results).toHaveLength(100);

      const limit = bulk.totalBytes - 1000 * bulk.fileSize;
      const planTimes: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        const started = performance.now();
        const planned = await f.services.storageCleanup.updateGlobalLimit(limit, false);
        planTimes.push(performance.now() - started);
        expect(planned.status).toBe("confirmation_required");
        if (planned.status === "confirmation_required") {
          expect(planned.candidateCount).toBe(500);
          expect(planned.candidateBytes).toBe(1000 * bulk.fileSize);
        }
      }

      const batchStarted = performance.now();
      const confirmed = await confirmGlobalLimit(f.services.storageCleanup, limit);
      const batchMs = performance.now() - batchStarted;
      expect(confirmed.status).toBe("saved");
      let batchFiles = 0;
      let batchItems = 0;
      if (confirmed.status === "saved") {
        batchFiles = confirmed.snapshot.batch?.totalFiles ?? 0;
        batchItems = confirmed.snapshot.batch?.items.length ?? 0;
      }
      expect(batchFiles).toBe(1000);
      expect(batchItems).toBe(500);

      // Event storm: 100 emissions must coalesce into one delayed reconcile.
      const internal = f.services.storageCleanup as unknown as {
        planSelection: (...args: unknown[]) => Promise<unknown>;
      };
      const originalPlanSelection = internal.planSelection.bind(f.services.storageCleanup);
      let planCalls = 0;
      let firstPlanStartedAt = 0;
      let planCompletedAt = 0;
      internal.planSelection = async (...args: unknown[]) => {
        planCalls += 1;
        if (!firstPlanStartedAt) firstPlanStartedAt = performance.now();
        try {
          return await originalPlanSelection(...args);
        } finally {
          planCompletedAt = performance.now();
        }
      };
      // A pending preview must not be rebuilt on every terminal event.
      const sample = f.services.recordings.get("bulk-rec-00000")!;
      for (let i = 0; i < 100; i++)
        f.services.events.emit({ type: "upload:updated", data: { recordingId: sample.id, status: "ok" } as never });
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(planCalls).toBe(0);
      f.services.db.prepare("UPDATE storage_trash_batches SET status='cancelled' WHERE status='pending'").run();
      const heapBefore = process.memoryUsage().heapUsed;
      const eventStarted = performance.now();
      for (let i = 0; i < 100; i += 1) {
        f.services.events.emit({ type: "upload:updated", data: { recordingId: sample.id, status: "ok" } as never });
      }
      const eventEmitMs = performance.now() - eventStarted;
      await new Promise((resolve) => setTimeout(resolve, 650));
      const deadline = Date.now() + 15_000;
      while ((planCalls === 0 || planCompletedAt === 0) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      const heapAfter = process.memoryUsage().heapUsed;
      expect(planCalls).toBe(1);
      expect(planCompletedAt).toBeGreaterThan(0);
      const reconcileStartMs = firstPlanStartedAt - eventStarted;
      const reconcileDoneMs = planCompletedAt - eventStarted;
      expect(reconcileStartMs).toBeGreaterThanOrEqual(500);
      expect(reconcileStartMs).toBeLessThan(5000);
      expect(reconcileDoneMs).toBeLessThan(5000);
      const batchRows = f.services.db
        .prepare("SELECT COUNT(*) AS count FROM storage_trash_batches WHERE status IN ('pending','executing')")
        .get() as { count: number };
      expect(batchRows.count).toBe(1);

      const metrics = {
        dataset: { recordings: bulk.recordingCount, manifestFiles: bulk.manifestCount, results: 100 },
        thresholdsMs: {
          snapshotP95: 1000,
          planP95: 2000,
          batchCreateMs: 4000,
          eventEmit100Ms: 500,
          reconcileAfterEventsMs: 5000,
        },
        measurementsMs: {
          snapshotRuns: snapshotTimes.map((v) => Math.round(v)),
          snapshotP95: Math.round(percentile(snapshotTimes, 95)),
          planRuns: planTimes.map((v) => Math.round(v)),
          planP95: Math.round(percentile(planTimes, 95)),
          batchCreateMs: Math.round(batchMs),
          eventEmit100Ms: Math.round(eventEmitMs),
          reconcileStartMs: Math.round(reconcileStartMs),
          reconcileDoneMs: Math.round(reconcileDoneMs),
        },
        batch: { files: batchFiles, items: batchItems },
        planCallsAfterEventStorm: planCalls,
        heapDeltaBytes: heapAfter - heapBefore,
        memory: process.memoryUsage(),
      };
      if (process.env.STORAGE_PERF_OUT) {
        writeFileSync(process.env.STORAGE_PERF_OUT, JSON.stringify(metrics, null, 2));
      }
      expect(percentile(snapshotTimes, 95)).toBeLessThan(1000);
      expect(percentile(planTimes, 95)).toBeLessThan(2000);
      expect(batchMs).toBeLessThan(4000);
      expect(eventEmitMs).toBeLessThan(500);
      expect(heapAfter - heapBefore).toBeLessThan(300 * MB);
    },
    120_000,
  );
});
