import { confirmGlobalLimit, confirmRoomLimit } from "./storage-cleanup-confirm.js";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { StorageCleanupRepo } from "../../../src/storage/cleanup/storage-cleanup.repo.js";
import {
  HOST,
  MB,
  createStorageFixture,
  insertClipJob,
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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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

describe("P0-1 清理执行期间禁止创建导出/后处理/上传/剪辑任务", () => {
  it("移动进行中相关创建与重试均返回409且不产生任务，释放后清理正常完成", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording(
      "p01-reverse.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    const uploadJob = f.services.uploader.uploadRepo.create({
      recordingId: rec.id,
      idempotencyKey: "rec_" + rec.id,
      remotePath: "remote/p01.flv",
      checkpoint: { source: "x", destination: "y", originals: {} },
    })!;
    f.services.db
      .prepare("UPDATE upload_jobs SET status='failed', error='等待重试' WHERE id=?")
      .run(uploadJob.id);
    insertClipJob(f.services, rec.id, "failed", "clip-p01-failed");
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([rec.id]);

    const entered = deferred();
    const gate = deferred();
    const original = f.trash.move.bind(f.trash);
    f.trash.move = async (files) => {
      entered.resolve();
      await gate.promise;
      return original(files);
    };
    await f.services.storageCleanup.executeBatchNow(batch!.id);
    await entered.promise;
    expect(f.services.recordingFiles.isLocked(rec.id)).toBe(true);

    const exportRes = await f.app.inject({
      method: "POST",
      url: "/api/v1/exports",
      headers: HOST,
      payload: { recordingIds: [rec.id], baseDir: f.temporary },
    });
    expect(exportRes.statusCode).toBe(409);
    expect(exportRes.json().error.code).toBe("RECORDING_NOT_AVAILABLE");
    expect(
      f.services.db.prepare("SELECT COUNT(*) AS c FROM export_jobs").get(),
    ).toEqual({ c: 0 });

    for (const url of [
      `/api/v1/recordings/${rec.id}/pipeline/start`,
      `/api/v1/recordings/${rec.id}/pipeline/retry`,
      `/api/v1/recordings/${rec.id}/upload`,
    ]) {
      const response = await f.app.inject({ method: "POST", url, headers: HOST });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("RECORDING_NOT_AVAILABLE");
    }
    expect(
      f.services.db.prepare("SELECT COUNT(*) AS c FROM pipeline_runs").get(),
    ).toEqual({ c: 0 });
    expect(
      f.services.db.prepare("SELECT COUNT(*) AS c FROM upload_jobs").get(),
    ).toEqual({ c: 1 });

    const clipRes = await f.app.inject({
      method: "POST",
      url: "/api/v1/clip-queue/export-range",
      headers: HOST,
      payload: {
        recordingId: rec.id,
        startSecond: 0,
        endSecond: 1,
        name: "片段",
        requestId: "req-p01-lock",
      },
    });
    expect(clipRes.statusCode).toBe(409);
    expect(clipRes.json().error.code).toBe("RECORDING_NOT_AVAILABLE");
    expect(
      f.services.db.prepare("SELECT COUNT(*) AS c FROM clip_queue").get(),
    ).toEqual({ c: 1 });

    const uploadRetry = await f.app.inject({
      method: "POST",
      url: `/api/v1/uploads/${uploadJob.id}/retry`,
      headers: HOST,
    });
    expect(uploadRetry.statusCode).toBe(409);
    expect(
      f.services.db
        .prepare("SELECT status FROM upload_jobs WHERE id=?")
        .get(uploadJob.id),
    ).toEqual({ status: "failed" });

    const clipRetry = await f.app.inject({
      method: "POST",
      url: "/api/v1/clip-queue/clip-p01-failed/retry",
      headers: HOST,
    });
    expect(clipRetry.statusCode).toBe(409);
    expect(
      f.services.db
        .prepare("SELECT state FROM clip_queue WHERE id='clip-p01-failed'")
        .get(),
    ).toEqual({ state: "failed" });

    gate.resolve();
    await idle(f);
    expect(f.trash.moved.map((item) => item.path)).toEqual([rec.file]);
    expect(f.services.recordingFiles.isLocked(rec.id)).toBe(false);
  });
});

describe("P0-2 执行阶段按原始结束时间重新排序预告名单", () => {
  it("直播间恢复正常后按全局最早优先移走B而不是A", async () => {
    const f = await fixture();
    const room2 = f.services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/2222",
      displayName: "直播间二",
    });
    const a = await f.makeRecording(
      "p02-a.flv",
      8,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T02:00:00.000Z",
    );
    const b = await f.makeRecording(
      "p02-b.flv",
      2,
      "2026-08-25T00:00:00.000Z",
      "2026-08-25T01:00:00.000Z",
      { roomId: room2.id, roomName: room2.displayName },
    );
    const c = await f.makeRecording(
      "p02-c.flv",
      10,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await confirmRoomLimit(f.services.storageCleanup, f.roomId, 10 * MB);
    await confirmGlobalLimit(f.services.storageCleanup, 9 * MB);
    await f.services.storageCleanup.setEnabled(true);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId).sort()).toEqual(
      [a.id, b.id, c.id].sort(),
    );

    await rm(c.file);
    await f.tickUntilDone(batch!.id);
    await idle(f);

    expect(f.trash.moved.map((item) => item.path)).toEqual([b.file]);
    expect(await readFile(a.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(8 * MB);
    expect(snapshot.results.find((item) => item.recordingId === a.id)).toMatchObject({
      status: "not_moved",
      movedFiles: 0,
    });
    expect(
      snapshot.results.find((item) => item.recordingId === a.id)?.reason,
    ).toContain("占用已恢复至上限以内");
    expect(snapshot.results.find((item) => item.recordingId === b.id)).toMatchObject({
      status: "trashed",
      movedBytes: 2 * MB,
    });
  });
});

describe("P1-1 执行中的正常 pending 操作不进入待核对且禁止人工解除", () => {
  it("移动未完成时待核对为空，核对接口返回409且状态不被改写", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording(
      "p11-pending.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    const entered = deferred();
    const gate = deferred();
    const original = f.trash.move.bind(f.trash);
    f.trash.move = async (files) => {
      entered.resolve();
      await gate.promise;
      return original(files);
    };
    await f.services.storageCleanup.executeBatchNow(batch.id);
    await entered.promise;

    expect(
      f.services.db
        .prepare(
          "SELECT status FROM storage_trash_ops WHERE recording_id=? ORDER BY created_at DESC LIMIT 1",
        )
        .get(rec.id),
    ).toEqual({ status: "pending" });
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.pendingReview).toEqual([]);

    const review = await f.app.inject({
      method: "POST",
      url: `/api/v1/settings/storage/review/${rec.id}`,
      headers: HOST,
    });
    expect(review.statusCode).toBe(409);
    expect(review.json().error.code).toBe("DIAGNOSTIC_CONFLICT");
    expect(
      f.services.db
        .prepare(
          "SELECT status FROM storage_trash_ops WHERE recording_id=? ORDER BY created_at DESC LIMIT 1",
        )
        .get(rec.id),
    ).toEqual({ status: "pending" });

    gate.resolve();
    await idle(f);
    expect(f.trash.moved.map((item) => item.path)).toEqual([rec.file]);
    expect((await f.services.storageCleanup.snapshot()).pendingReview).toEqual([]);
  });

  it("条件更新遇到并发状态变化时返回false且不覆盖原状态", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "p11-race.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    const manifest = f.services.recordingFiles.manifestEntries(rec.id)[0]!;
    const now = f.clock.iso();
    f.services.db
      .prepare(
        "INSERT INTO storage_trash_ops(id,batch_id,recording_id,path,fingerprint,size_bytes,status,error,created_at,updated_at) VALUES (?,NULL,?,?,?,?,?,?,?,?)",
      )
      .run(
        "op-p11-race",
        rec.id,
        rec.file,
        manifest.fingerprint,
        rec.size,
        "pending",
        null,
        now,
        now,
      );
    const repo = new StorageCleanupRepo(f.services.db);
    const op = repo.quarantineOpsForRecording(rec.id)[0]!;
    f.services.db
      .prepare(
        "UPDATE storage_trash_ops SET status='interrupted', updated_at=? WHERE id=?",
      )
      .run("2026-08-27T02:00:00.000Z", op.id);
    expect(
      repo.resolveTrashOp(
        op.id,
        { status: op.status, updatedAt: op.updated_at },
        "并发核对",
        "2026-08-27T03:00:00.000Z",
      ),
    ).toBe(false);
    expect(
      f.services.db
        .prepare("SELECT status FROM storage_trash_ops WHERE id=?")
        .get(op.id),
    ).toEqual({ status: "interrupted" });
  });
});

describe("P1-2 人工核对验证原始操作指纹", () => {
  it("同路径同大小替换并重登记后仍继续保护，恢复原始文件后可解除", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "p12-fingerprint.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    const original = f.services.recordingFiles.manifestEntries(rec.id)[0]!;
    const backup = path.join(f.directory, "p12-original.flv");
    await rename(rec.file, backup);
    await writeFile(rec.file, Buffer.alloc(2 * MB, 9));
    await f.services.recordingFiles.trackVideoFile(rec.id, rec.file, "primary");
    const replaced = f.services.recordingFiles.manifestEntries(rec.id)[0]!;
    expect(replaced.fingerprint).not.toBe(original.fingerprint);
    const now = f.clock.iso();
    f.services.db
      .prepare(
        "INSERT INTO storage_trash_ops(id,batch_id,recording_id,path,fingerprint,size_bytes,status,error,created_at,updated_at) VALUES (?,NULL,?,?,?,?,?,?,?,?)",
      )
      .run(
        "op-p12",
        rec.id,
        rec.file,
        original.fingerprint,
        original.size_bytes,
        "unconfirmed",
        "模拟回执丢失",
        now,
        now,
      );

    const failed = await f.app.inject({
      method: "POST",
      url: `/api/v1/settings/storage/review/${rec.id}`,
      headers: HOST,
    });
    expect(failed.statusCode).toBe(200);
    expect(failed.json()).toMatchObject({ resolved: false });
    expect(failed.json().reason).toContain("指纹不一致");
    expect(failed.json().snapshot.pendingReview).toHaveLength(1);
    expect(
      f.services.db
        .prepare("SELECT status FROM storage_trash_ops WHERE id='op-p12'")
        .get(),
    ).toEqual({ status: "unconfirmed" });

    await rm(rec.file);
    await rename(backup, rec.file);
    await f.services.recordingFiles.trackVideoFile(rec.id, rec.file, "primary");
    const restored = f.services.recordingFiles.manifestEntries(rec.id)[0]!;
    expect(restored.fingerprint).toBe(original.fingerprint);
    const resolved = await f.app.inject({
      method: "POST",
      url: `/api/v1/settings/storage/review/${rec.id}`,
      headers: HOST,
    });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json()).toMatchObject({ resolved: true, reason: null });
    expect(resolved.json().snapshot.pendingReview).toEqual([]);
  });
});

describe("P1-3 移动结果不确定且原文件缺失时的人工处理", () => {
  it("默认核对不自动认定成功，人工确认缺失后完整解除且不记为成功移入回收站", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording(
      "p13-unconfirmed.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    const original = f.trash.move.bind(f.trash);
    f.trash.move = async (files) => {
      const results = await original(files);
      return results.map((result) => ({
        path: result.path,
        status: "unconfirmed" as const,
        reason: "模拟回执丢失",
      }));
    };
    await f.tickUntilDone(batch.id);
    await idle(f);

    expect(f.trash.moved.map((item) => item.path)).toEqual([rec.file]);
    await expect(readFile(rec.file)).rejects.toThrow();
    let snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(0);
    expect(snapshot.pendingReview[0]).toMatchObject({
      recordingId: rec.id,
      reason: "上次移入回收站结果待核对，该录像已暂停自动清理",
    });
    expect(
      f.services.db
        .prepare("SELECT status FROM recording_trash WHERE recording_id=?")
        .get(rec.id),
    ).toBeUndefined();

    const verify = await f.app.inject({
      method: "POST",
      url: `/api/v1/settings/storage/review/${rec.id}`,
      headers: HOST,
    });
    expect(verify.statusCode).toBe(200);
    expect(verify.json()).toMatchObject({
      resolved: false,
      canConfirmMissing: true,
    });
    expect(verify.json().reason).toContain("原位置文件缺失");
    expect(verify.json().reason).toContain("移动结果无法确认");
    expect(verify.json().snapshot.pendingReview).toHaveLength(1);
    expect(
      f.services.db
        .prepare(
          "SELECT status FROM storage_trash_ops WHERE recording_id=? ORDER BY created_at DESC LIMIT 1",
        )
        .get(rec.id),
    ).toEqual({ status: "unconfirmed" });
    expect(f.services.recordingFiles.manifestEntries(rec.id)[0]?.state).toBe("present");

    const confirmed = await f.app.inject({
      method: "POST",
      url: `/api/v1/settings/storage/review/${rec.id}`,
      headers: HOST,
      payload: { action: "confirm-missing" },
    });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toMatchObject({
      resolved: true,
      reason: null,
      canConfirmMissing: false,
    });
    expect(confirmed.json().snapshot.pendingReview).toEqual([]);
    const op = f.services.db
      .prepare(
        "SELECT status, error FROM storage_trash_ops WHERE recording_id=? ORDER BY created_at DESC LIMIT 1",
      )
      .get(rec.id) as { status: string; error: string };
    expect(op.status).toBe("resolved");
    expect(op.error).toContain("人工确认");
    expect(op.error).toContain("未记录为成功移入回收站");
    expect(f.services.recordingFiles.manifestEntries(rec.id)[0]?.state).toBe("missing");
    expect(
      f.services.db
        .prepare("SELECT status FROM recording_trash WHERE recording_id=?")
        .get(rec.id),
    ).toBeUndefined();
    snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(0);
    expect(snapshot.results.find((item) => item.recordingId === rec.id)).toMatchObject({
      status: "not_moved",
      movedFiles: 0,
    });
  });
});

describe("P1-4 大批量实际执行性能与外部变化重核", () => {
  it("100 条录像实际执行复用量快照，占用统计远少于移动次数", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const made: Array<{ id: string; file: string }> = [];
    const base = Date.parse("2026-08-01T00:00:00.000Z");
    for (let i = 0; i < 100; i += 1) {
      const started = new Date(base + i * 2000).toISOString();
      const ended = new Date(base + i * 2000 + 1000).toISOString();
      const dirName = `p14-d${String(i).padStart(3, "0")}`;
      await mkdir(path.join(f.directory, dirName), { recursive: true });
      made.push(
        await f.makeRecording(
          `${dirName}/p14-${String(i).padStart(3, "0")}.flv`,
          0.01,
          started,
          ended,
        ),
      );
    }
    await confirmGlobalLimit(f.services.storageCleanup, 1);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items).toHaveLength(100);

    const internal = f.services.storageCleanup as unknown as {
      occupancyService: {
        collect: (...args: unknown[]) => Promise<unknown>;
      };
    };
    const occupancy = internal.occupancyService;
    const originalCollect = occupancy.collect.bind(occupancy);
    let collectCalls = 0;
    occupancy.collect = async (...args: unknown[]) => {
      collectCalls += 1;
      return originalCollect(...args);
    };

    const started = performance.now();
    await f.services.storageCleanup.executeBatchNow(batch!.id);
    await waitBatchCompleted(f, batch!.id);
    await idle(f);
    const elapsedMs = performance.now() - started;

    expect(f.trash.moved).toHaveLength(100);
    expect(collectCalls).toBeLessThanOrEqual(3);
    expect(elapsedMs).toBeLessThan(5000);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(0);
    expect(snapshot.batch).toBeNull();
    expect(snapshot.results.filter((item) => item.status === "trashed")).toHaveLength(100);
  });

  it("执行期间其他目录文件被外部删除时在下次决策前全量重核", async () => {
    const f = await fixture();
    await mkdir(path.join(f.directory, "dirA"), { recursive: true });
    await mkdir(path.join(f.directory, "dirB"), { recursive: true });
    const a = await f.makeRecording(
      "dirA/a.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const b = await f.makeRecording(
      "dirB/b.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([a.id, b.id]);

    const original = f.trash.move.bind(f.trash);
    let calls = 0;
    f.trash.move = async (files) => {
      const results = await original(files);
      calls += 1;
      if (calls === 1) await rm(b.file);
      return results;
    };
    await f.tickUntilDone(batch!.id);
    await idle(f);

    expect(f.trash.moved.map((item) => item.path)).toEqual([a.file]);
    expect(await readFile(b.file).catch(() => null)).toBeNull();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(0);
    expect(snapshot.results.find((item) => item.recordingId === b.id)).toMatchObject({
      status: "not_moved",
      movedFiles: 0,
    });
    expect(
      snapshot.results.find((item) => item.recordingId === b.id)?.reason,
    ).toContain("已不在原位置");
  });

  it("执行期间业务事件使占用快照失效并重新统计", async () => {
    const f = await fixture();
    const a = await f.makeRecording(
      "p14-event-a.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const b = await f.makeRecording(
      "p14-event-b.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([a.id, b.id]);

    const internal = f.services.storageCleanup as unknown as {
      occupancyService: {
        collect: (...args: unknown[]) => Promise<unknown>;
      };
    };
    const occupancy = internal.occupancyService;
    const originalCollect = occupancy.collect.bind(occupancy);
    let collectCalls = 0;
    occupancy.collect = async (...args: unknown[]) => {
      collectCalls += 1;
      return originalCollect(...args);
    };

    const original = f.trash.move.bind(f.trash);
    let calls = 0;
    f.trash.move = async (files) => {
      const results = await original(files);
      calls += 1;
      if (calls === 1) {
        f.services.db.prepare("DELETE FROM recordings WHERE id=?").run(b.id);
        f.services.events.emit({ type: "recording:deleted", data: { id: b.id } });
      }
      return results;
    };
    await f.tickUntilDone(batch!.id);
    await idle(f);

    expect(f.trash.moved.map((item) => item.path)).toEqual([a.file]);
    expect(collectCalls).toBeGreaterThanOrEqual(3);
  });
});
