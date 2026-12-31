import { confirmGlobalLimit, confirmRoomLimit } from "./storage-cleanup-confirm.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST, MB, createStorageFixture, waitFor, type StorageFixture } from "./storage-cleanup-suite.js";

const fixtures: StorageFixture[] = [];

async function fixture() {
  const created = await createStorageFixture();
  fixtures.push(created);
  return created;
}

afterEach(async () => {
  for (const item of fixtures.splice(0).reverse()) await item.close();
});

const storage = "/api/v1/settings/storage";

describe("G1. API 契约与事件", () => {
  it("G1 配置与快照端点返回完整结构并发出 storage:updated", async () => {
    const f = await fixture();
    const events: Array<{ batchId: string | null; status: string }> = [];
    const off = f.services.events.on((event) => {
      if (event.type === "storage:updated") events.push(event.data);
    });
    try {
      const snapshot = await f.app.inject({ method: "GET", url: storage, headers: HOST });
      expect(snapshot.statusCode).toBe(200);
      expect(snapshot.json()).toMatchObject({
        enabled: false,
        paused: false,
        pausedReason: null,
        native: { available: true },
        occupancy: { heldBytes: 0, files: 0 },
        global: { limitBytes: 0, occupiedBytes: 0, overBytes: 0, effectiveLimitBytes: 0 },
        protected: [],
        results: [],
        batch: null,
        blocked: [],
        lastReason: null,
      });

      const rec = await f.makeRecording("api.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
      const globalSaved = await f.app.inject({
        method: "PUT",
        url: `${storage}/limits/global`,
        headers: HOST,
        payload: { limitBytes: 1 * MB, confirm: false },
      });
      expect(globalSaved.statusCode).toBe(200);
      expect(globalSaved.json().status).toBe("saved");
      expect(globalSaved.json().snapshot.global.limitBytes).toBe(1 * MB);
      expect(globalSaved.json().snapshot.batch).toBeNull();

      const roomSaved = await f.app.inject({
        method: "PUT",
        url: `${storage}/rooms/${f.roomId}/limit`,
        headers: HOST,
        payload: { limitBytes: 0 },
      });
      expect(roomSaved.statusCode).toBe(200);
      expect(roomSaved.json().status).toBe("saved");

      const enabled = await f.app.inject({
        method: "PUT",
        url: `${storage}/enabled`,
        headers: HOST,
        payload: { enabled: true },
      });
      expect(enabled.statusCode).toBe(200);
      const batch = enabled.json().batch;
      expect(batch).toMatchObject({ status: "pending", remainingMs: 60_000, totalFiles: 1, totalBytes: 2 * MB });
      expect(batch.items[0]).toMatchObject({ recordingId: rec.id, hitScope: "global", title: "api.flv" });
      expect(batch.items[0].files[0].path).toBe(rec.file);

      const checked = await f.app.inject({ method: "POST", url: `${storage}/check`, headers: HOST });
      expect(checked.statusCode).toBe(200);
      expect(checked.json().batch.id).toBe(batch.id);
      expect(checked.json().batch.remainingMs).toBe(60_000);

      const batchGet = await f.app.inject({ method: "GET", url: `${storage}/batch`, headers: HOST });
      expect(batchGet.statusCode).toBe(200);
      expect(batchGet.json().batch.id).toBe(batch.id);

      const pausedCountdown = await f.app.inject({ method: "POST", url: `${storage}/batch/${batch.id}/pause-countdown`, headers: HOST });
      expect(pausedCountdown.statusCode).toBe(200);
      expect(pausedCountdown.json().batch.remainingMs).toBe(60_000);

      const tick = await f.app.inject({ method: "POST", url: `${storage}/batch/${batch.id}/tick`, headers: HOST });
      expect(tick.statusCode).toBe(200);
      expect(tick.json().batch.remainingMs).toBe(60_000);
      f.clock.advance(1000);
      const tick2 = await f.app.inject({ method: "POST", url: `${storage}/batch/${batch.id}/tick`, headers: HOST });
      expect(tick2.json().batch.remainingMs).toBe(59_000);

      const removed = await f.app.inject({ method: "DELETE", url: `${storage}/batch/${batch.id}/items/${rec.id}`, headers: HOST });
      expect(removed.statusCode).toBe(200);
      expect(removed.json().batch).toMatchObject({ status: "dismissed", items: [] });
      const afterRemove = await f.app.inject({ method: "GET", url: storage, headers: HOST });
      expect(afterRemove.json().batch).toBeNull();
      expect(afterRemove.json().protected.map((item: { recordingId: string }) => item.recordingId)).toEqual([rec.id]);
      expect(afterRemove.json().blocked).toEqual([
        expect.objectContaining({
          scope: "global",
          reason: "部分旧录像已加入保护",
        }),
      ]);

      const restored = await f.app.inject({ method: "DELETE", url: `${storage}/protected/${rec.id}`, headers: HOST });
      expect(restored.statusCode).toBe(200);
      expect(restored.json().protected).toEqual([]);

      const paused = await f.app.inject({ method: "POST", url: `${storage}/pause`, headers: HOST });
      expect(paused.statusCode).toBe(200);
      expect(paused.json().paused).toBe(true);
      const resumed = await f.app.inject({ method: "POST", url: `${storage}/resume`, headers: HOST });
      expect(resumed.statusCode).toBe(200);
      expect(resumed.json().paused).toBe(false);
      expect(resumed.json().batch.status).toBe("pending");

      expect(events.length).toBeGreaterThan(0);
      expect(events.some((event) => event.batchId === batch.id)).toBe(true);
      expect(events.some((event) => event.status === "pending")).toBe(true);
      expect(events.every((event) => typeof event.status === "string")).toBe(true);
    } finally {
      off();
    }
  });

  it("G1 cancel 与 DELETE batch 端点暂停清理，缺失批次返回 404", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("cancel-api.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch1 = f.services.storageCleanup.batchView()!;
    const cancelled = await f.app.inject({ method: "POST", url: `${storage}/batch/${batch1.id}/cancel`, headers: HOST });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().batch).toBeNull();
    expect(cancelled.json().snapshot).toMatchObject({ paused: true, batch: null });

    const resumed = await f.app.inject({ method: "POST", url: `${storage}/resume`, headers: HOST });
    expect(resumed.statusCode).toBe(200);
    const batch2 = resumed.json().batch;
    expect(batch2?.id).not.toBe(batch1.id);
    expect(batch2?.items[0]?.recordingId).toBe(rec.id);
    const deleted = await f.app.inject({ method: "DELETE", url: `${storage}/batch/${batch2.id}`, headers: HOST });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().batch).toBeNull();
    expect(deleted.json().snapshot).toMatchObject({ paused: true, batch: null });

    for (const request of [
      { method: "POST" as const, url: `${storage}/batch/missing/execute` },
      { method: "POST" as const, url: `${storage}/batch/missing/cancel` },
      { method: "DELETE" as const, url: `${storage}/batch/missing` },
      { method: "DELETE" as const, url: `${storage}/batch/missing/items/${rec.id}` },
    ]) {
      const response = await f.app.inject({ ...request, headers: HOST });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe("RESOURCE_NOT_FOUND");
    }
    const missingTick = await f.app.inject({ method: "POST", url: `${storage}/batch/missing/tick`, headers: HOST });
    expect(missingTick.statusCode).toBe(200);
    expect(missingTick.json()).toEqual({ batch: null });
    const missingPause = await f.app.inject({ method: "POST", url: `${storage}/batch/missing/pause-countdown`, headers: HOST });
    expect(missingPause.statusCode).toBe(200);
    expect(missingPause.json()).toEqual({ batch: null });
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
  });

  it("G1 暂停时快照提供待清理预览，移除预览录像会转为保护", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("preview-api.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    await f.app.inject({ method: "POST", url: `${storage}/pause`, headers: HOST });

    const paused = await f.app.inject({ method: "GET", url: storage, headers: HOST });
    expect(paused.json()).toMatchObject({ enabled: true, paused: true, batch: null });
    expect(paused.json().preview).toMatchObject([
      {
        recordingId: rec.id,
        roomId: f.roomId,
        primaryPath: rec.file,
        sizeBytes: 2 * MB,
      },
    ]);

    const removed = await f.app.inject({
      method: "DELETE",
      url: `${storage}/pending/${rec.id}`,
      headers: HOST,
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().preview).toEqual([]);
    expect(removed.json().protected.map((item: { recordingId: string }) => item.recordingId)).toEqual([rec.id]);
    expect(await readFile(rec.file)).toBeTruthy();

    const missing = await f.app.inject({
      method: "DELETE",
      url: `${storage}/pending/missing`,
      headers: HOST,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe("RESOURCE_NOT_FOUND");
  });

  it("G1 执行中批次不能取消或移除录像，返回 422", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("executing-api.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = f.trash.move.bind(f.trash);
    f.trash.move = async (files) => {
      markStarted();
      await gate;
      return original(files);
    };
    const executed = await f.app.inject({ method: "POST", url: `${storage}/batch/${batch.id}/execute`, headers: HOST });
    expect(executed.statusCode).toBe(200);
    expect(executed.json().batch.status).toBe("executing");
    await started;
    const cancel = await f.app.inject({ method: "POST", url: `${storage}/batch/${batch.id}/cancel`, headers: HOST });
    expect(cancel.statusCode).toBe(422);
    expect(cancel.json().error.code).toBe("CONFIG_INVALID");
    const remove = await f.app.inject({ method: "DELETE", url: `${storage}/batch/${batch.id}/items/${rec.id}`, headers: HOST });
    expect(remove.statusCode).toBe(422);
    expect(remove.json().error.code).toBe("CONFIG_INVALID");
    const deleteBatch = await f.app.inject({ method: "DELETE", url: `${storage}/batch/${batch.id}`, headers: HOST });
    expect(deleteBatch.statusCode).toBe(422);
    release();
    await waitFor(() => f.services.storageCleanup.batchView() === null);
    expect(f.trash.moved).toHaveLength(1);
  });

  it("G2 事件风暴合并为一次评估并只创建一个待处理批次", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
    const rec = await f.makeRecording("storm.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    const recording = f.services.recordings.get(rec.id)!;
    for (let i = 0; i < 100; i += 1) {
      f.services.events.emit({ type: "recording:updated", data: recording });
    }
    await waitFor(() => f.services.storageCleanup.batchView() !== null);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const rows = f.services.db.prepare("SELECT id FROM storage_trash_batches WHERE status='pending'").all();
    expect(rows).toHaveLength(1);
    expect(f.services.storageCleanup.batchView()?.items.map((item) => item.recordingId)).toEqual([rec.id]);
    expect(f.trash.calls).toHaveLength(0);
  });

  it("G2 并发立即执行请求经 API 串行化，只移动一次", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("api-concurrent.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = f.trash.move.bind(f.trash);
    f.trash.move = async (files) => {
      markStarted();
      await gate;
      return original(files);
    };
    const request = () => f.app.inject({ method: "POST", url: `${storage}/batch/${batch.id}/execute`, headers: HOST });
    const responses = await Promise.all([request(), request(), request()]);
    expect(responses.every((response) => response.statusCode === 200)).toBe(true);
    expect(responses.every((response) => response.json().batch.status === "executing")).toBe(true);
    await started;
    release();
    await waitFor(() => f.services.storageCleanup.batchView() === null);
    expect(f.trash.calls).toHaveLength(1);
    expect(f.trash.moved).toHaveLength(1);
    const again = await request();
    expect(again.statusCode).toBe(422);
    expect(again.json().error.code).toBe("CONFIG_INVALID");
  });
});

describe("G3. 安全底线静态守卫", () => {
  it("G3 清理服务与原生助手实现不包含永久删除 API 或 shell 调用", async () => {
    const backendRoot = path.resolve(process.cwd(), "src");
    const cleanup = await readFile(path.join(backendRoot, "storage", "cleanup", "storage-cleanup.ts"), "utf8");
    const native = await readFile(path.join(backendRoot, "storage", "native-trash.ts"), "utf8");
    for (const source of [cleanup, native]) {
      expect(source).not.toMatch(/\b(unlink|unlinkSync|rmSync|rmdir|rmdirSync|rimraf)\s*\(/);
      expect(source).not.toMatch(/from\s+["']node:fs["'][^\n]*\b(unlink|rmSync|rmdir)/);
    }
    expect(cleanup).toMatch(/import \{ lstat \} from "node:fs\/promises"/);
    expect(native).not.toMatch(/shell\s*:\s*true/);
    expect(native).not.toMatch(/\bexec(Sync)?\s*\(/);
    const rust = await readFile(path.resolve(process.cwd(), "..", "frontend", "src-tauri", "src", "bin", "lr-trash-helper.rs"), "utf8");
    expect(rust).not.toMatch(/remove_file|remove_dir_all/);
    expect(rust).toMatch(/FOF_ALLOWUNDO/);
    expect(rust).toMatch(/IFileOperation/);
    expect(rust).toMatch(/FOFX_RECYCLEONDELETE/);
    expect(rust).not.toMatch(/SHFileOperationW/);
    expect(rust).toMatch(/trashItemAtURL/);
  });
});
