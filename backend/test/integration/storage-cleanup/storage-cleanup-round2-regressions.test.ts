import { confirmGlobalLimit, confirmRoomLimit } from "./storage-cleanup-confirm.js";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HOST,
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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(async () => {
  for (const item of fixtures.splice(0).reverse()) await item.close();
});

describe("P0-1 清理执行期间占用下降时重新核对需求", () => {
  it("移动 A 后用户同时删除 C，不再继续移动预告中的 B", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const a = await f.makeRecording(
      "p01-a.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const b = await f.makeRecording(
      "p01-b.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    const c = await f.makeRecording(
      "p01-c.flv",
      2,
      "2026-08-28T00:00:00.000Z",
      "2026-08-28T01:00:00.000Z",
    );
    await confirmGlobalLimit(f.services.storageCleanup, 3 * MB);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([a.id, b.id]);

    const original = f.trash.move.bind(f.trash);
    let calls = 0;
    f.trash.move = async (files) => {
      const results = await original(files);
      calls += 1;
      if (calls === 1) await rm(c.file);
      return results;
    };

    await f.tickUntilDone(batch!.id);
    await idle(f);

    expect(f.trash.calls).toHaveLength(1);
    expect(f.trash.moved.map((item) => item.path)).toEqual([a.file]);
    await expect(readFile(a.file)).rejects.toThrow();
    expect(await readFile(b.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(2 * MB);
    expect(snapshot.results.find((item) => item.recordingId === a.id)).toMatchObject({
      status: "trashed",
      movedFiles: 1,
    });
    const kept = snapshot.results.find((item) => item.recordingId === b.id);
    expect(kept).toMatchObject({ status: "not_moved", movedFiles: 0 });
    expect(kept?.reason).toContain("占用已恢复至上限以内");
    expect(snapshot.batch).toBeNull();
  });
});

describe("P0-2 导出任务关联录像保护", () => {
  it("queued/running 导出任务阻止预告，完成或取消后恢复可预告", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "p02-plan.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await f.services.storageCleanup.setEnabled(true);
    f.services.db
      .prepare("INSERT INTO export_jobs(id,status,recording_ids) VALUES ('job-plan','running',?)")
      .run(JSON.stringify([rec.id]));

    const planned = await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
    expect(planned).toMatchObject({ status: "confirmation_required", candidateCount: 0 });
    const saved = await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    expect(saved.status).toBe("saved");
    if (saved.status === "saved") expect(saved.snapshot.batch).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();

    for (const status of ["ok", "partial", "failed", "cancelled"]) {
      f.services.db.prepare("UPDATE export_jobs SET status=? WHERE id='job-plan'").run(status);
      const preview = await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
      expect(preview).toMatchObject({ status: "confirmation_required", candidateCount: 1 });
    }

    f.services.db.prepare("UPDATE export_jobs SET status='queued' WHERE id='job-plan'").run();
    await f.services.storageCleanup.manualCheck();
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
  });

  it("预告后启动导出任务时执行阶段保留录像，导出结束后可重新预告", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "p02-exec.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([rec.id]);
    f.services.db
      .prepare("INSERT INTO export_jobs(id,status,recording_ids) VALUES ('job-exec','queued',?)")
      .run(JSON.stringify([rec.id]));

    await f.tickUntilDone(batch!.id);
    await idle(f);

    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    const result = snapshot.results.find((item) => item.recordingId === rec.id);
    expect(result).toMatchObject({ status: "not_moved", movedFiles: 0 });
    expect(result?.reason).toContain("任务使用");
    expect(snapshot.batch).toBeNull();

    f.services.db.prepare("UPDATE export_jobs SET status='ok' WHERE id='job-exec'").run();
    await f.services.storageCleanup.manualCheck();
    expect(
      f.services.storageCleanup.batchView()?.items.map((item) => item.recordingId),
    ).toEqual([rec.id]);
  });
});

describe("P0-3 应用重置与自动清理并发互斥", () => {
  it("自动清理执行中拒绝重置，执行完成后允许重置并清空全部状态", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording(
      "p03-busy.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    const gate = deferred();
    let entered = false;
    const original = f.trash.move.bind(f.trash);
    f.trash.move = async (files) => {
      entered = true;
      await gate.promise;
      return original(files);
    };
    const executing = await f.services.storageCleanup.executeBatchNow(batch.id);
    expect(executing?.status).toBe("executing");
    await waitFor(() => entered);

    const busyReset = await f.app.inject({
      method: "POST",
      url: "/api/v1/settings/reset",
      headers: HOST,
      payload: { confirm: "RESET", keepRecordings: true },
    });
    expect(busyReset.statusCode).toBe(409);
    expect(busyReset.json().error.code).toBe("DIAGNOSTIC_CONFLICT");

    gate.resolve();
    await waitFor(() => f.services.storageCleanup.batchView() === null);
    await idle(f);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.results.find((item) => item.recordingId === rec.id)).toMatchObject({
      status: "trashed",
      movedFiles: 1,
    });
    expect(f.trash.moved.map((item) => item.path)).toEqual([rec.file]);

    const reset = await f.app.inject({
      method: "POST",
      url: "/api/v1/settings/reset",
      headers: HOST,
      payload: { confirm: "RESET", keepRecordings: true },
    });
    expect(reset.statusCode).toBe(200);
    expect(reset.json()).toMatchObject({ ok: true, keptRecordings: true });
    for (const table of [
      "storage_cleanup_results",
      "storage_trash_batches",
      "storage_trash_ops",
      "recording_trash",
      "recordings",
    ]) {
      expect(f.services.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()).toEqual({
        c: 0,
      });
    }
  });

  it("重置开始后在飞移动的旧异步任务不会写回数据库", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording(
      "p03-stale.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    const gate = deferred();
    let entered = false;
    const original = f.trash.move.bind(f.trash);
    f.trash.move = async (files) => {
      entered = true;
      await gate.promise;
      return original(files);
    };
    await f.services.storageCleanup.executeBatchNow(batch.id);
    await waitFor(() => entered);

    f.services.resetting = true;
    f.services.storageCleanup.beginReset();
    expect(await f.services.storageCleanup.tick(batch.id)).toBeNull();
    await expect(f.services.storageCleanup.executeBatchNow(batch.id)).rejects.toMatchObject({
      code: "DIAGNOSTIC_CONFLICT",
    });
    f.services.db.exec(
      "DELETE FROM storage_trash_ops; DELETE FROM storage_trash_batches; DELETE FROM storage_cleanup_results; DELETE FROM recording_trash;",
    );

    gate.resolve();
    await waitFor(() => !f.services.storageCleanup.busy);

    for (const table of [
      "storage_cleanup_results",
      "storage_trash_batches",
      "storage_trash_ops",
      "recording_trash",
    ]) {
      expect(f.services.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()).toEqual({
        c: 0,
      });
    }
    expect(f.services.recordingFiles.manifestEntries(rec.id)[0]?.state).toBe("present");
    f.services.storageCleanup.endReset();
    f.services.resetting = false;
  });

  it("重置期间拒绝创建批次、执行清理和修改策略", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "p03-gate.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await f.services.storageCleanup.setEnabled(true);
    f.services.resetting = true;
    f.services.storageCleanup.beginReset();

    await expect(
      confirmGlobalLimit(f.services.storageCleanup, 1 * MB),
    ).rejects.toMatchObject({ code: "DIAGNOSTIC_CONFLICT" });
    await expect(f.services.storageCleanup.setEnabled(false)).rejects.toMatchObject({
      code: "DIAGNOSTIC_CONFLICT",
    });
    const snapshot = await f.services.storageCleanup.manualCheck();
    expect(snapshot.batch).toBeNull();
    f.services.events.emit({
      type: "recording:updated",
      data: f.services.recordings.get(rec.id)!,
    });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.services.storageCleanup.snapshot).toBeTruthy();
    expect(f.trash.calls).toHaveLength(0);
    expect(f.services.db.prepare("SELECT COUNT(*) AS c FROM storage_trash_batches").get()).toEqual({
      c: 0,
    });

    f.services.storageCleanup.endReset();
    f.services.resetting = false;
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    expect(
      f.services.storageCleanup.batchView()?.items.map((item) => item.recordingId),
    ).toEqual([rec.id]);
  });
});

describe("P1-1 暂停自动清理后停止批次剩余录像", () => {
  it("A 移动完成后暂停，B 保留在原位置且批次结束", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const a = await f.makeRecording(
      "p11-a.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const b = await f.makeRecording(
      "p11-b.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([a.id, b.id]);

    const original = f.trash.move.bind(f.trash);
    let calls = 0;
    f.trash.move = async (files) => {
      const results = await original(files);
      calls += 1;
      if (calls === 1) await f.services.storageCleanup.pause();
      return results;
    };

    await f.tickUntilDone(batch!.id);
    await idle(f);

    expect(f.trash.calls).toHaveLength(1);
    expect(f.trash.moved.map((item) => item.path)).toEqual([a.file]);
    await expect(readFile(a.file)).rejects.toThrow();
    expect(await readFile(b.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.paused).toBe(true);
    expect(snapshot.batch).toBeNull();
    expect(snapshot.results.find((item) => item.recordingId === a.id)).toMatchObject({
      status: "trashed",
    });
    expect(snapshot.results.find((item) => item.recordingId === b.id)).toBeUndefined();
    const row = f.services.db
      .prepare("SELECT status, reason FROM storage_trash_batches WHERE id=?")
      .get(batch!.id) as { status: string; reason: string | null };
    expect(row.status).toBe("completed");
    expect(row.reason).toContain("暂停");
  });
});

describe("P1-2 身份校验失败的录像不进入清理预告", () => {
  it("文件被替换且未重新登记时跳过该录像，不影响其他正常录像清理", async () => {
    const f = await fixture();
    const replaced = await f.makeRecording(
      "p12-replaced.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const healthy = await f.makeRecording(
      "p12-healthy.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await rm(replaced.file);
    const replacement = Buffer.alloc(3 * MB, 7);
    await writeFile(replaced.file, replacement);
    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([healthy.id]);

    await f.tickUntilDone(batch!.id);
    await idle(f);

    expect(f.trash.moved.map((item) => item.path)).toEqual([healthy.file]);
    expect((await readFile(replaced.file)).equals(replacement)).toBe(true);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.results.find((item) => item.recordingId === healthy.id)).toMatchObject({
      status: "trashed",
    });
    expect(snapshot.batch).toBeNull();
    await f.services.storageCleanup.manualCheck();
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(1);
    expect((await readFile(replaced.file)).equals(replacement)).toBe(true);
  });
});

describe("P1-3 缺失录像恢复后重新计入占用", () => {
  it("缺失文件恢复后重新计入占用，同名替换文件不会被误认", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const missing = await f.makeRecording(
      "p13-missing.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const kept = await f.makeRecording(
      "p13-kept.flv",
      4,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await confirmGlobalLimit(f.services.storageCleanup, 5 * MB);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([missing.id]);

    const backup = path.join(f.directory, "p13-backup.flv");
    await rename(missing.file, backup);
    await f.tickUntilDone(batch!.id);
    await idle(f);

    expect(f.services.recordingFiles.manifestEntries(missing.id)[0]?.state).toBe("missing");
    let snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(4 * MB);
    expect(snapshot.results.find((item) => item.recordingId === missing.id)?.reason).toContain(
      "已不在原位置",
    );
    expect(snapshot.batch).toBeNull();

    const replacement = Buffer.alloc(2 * MB, 7);
    await writeFile(missing.file, replacement);
    snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(4 * MB);
    expect(f.services.recordingFiles.manifestEntries(missing.id)[0]?.state).toBe("missing");

    await rm(missing.file);
    await rename(backup, missing.file);
    snapshot = await f.services.storageCleanup.snapshot();
    expect(f.services.recordingFiles.manifestEntries(missing.id)[0]?.state).toBe("present");
    expect(snapshot.occupancy.heldBytes).toBe(6 * MB);
    expect(snapshot.occupancy.files).toBe(2);
    expect(await readFile(kept.file)).toBeTruthy();
  });
});

describe("P1-4 待核对录像展示与人工解除", () => {
  function insertQuarantineOp(f: StorageFixture, rec: { id: string; file: string; size: number }, status: string) {
    const manifest = f.services.recordingFiles.manifestEntries(rec.id)[0]!;
    const now = f.clock.iso();
    f.services.db
      .prepare(
        "INSERT INTO storage_trash_ops(id,batch_id,recording_id,path,fingerprint,size_bytes,status,error,created_at,updated_at) VALUES (?,NULL,?,?,?,?,?,?,?,?)",
      )
      .run(
        "op-review",
        rec.id,
        rec.file,
        manifest.fingerprint!,
        rec.size,
        status,
        status === "pending" ? null : "无法确认是否进入回收站",
        now,
        now,
      );
  }

  it("展示待核对原因，API 核对确认后解除保护并允许重新预告", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "p14-resolve.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await f.services.storageCleanup.setEnabled(true);
    insertQuarantineOp(f, rec, "pending");

    let snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.pendingReview).toHaveLength(1);
    expect(snapshot.pendingReview[0]).toMatchObject({
      recordingId: rec.id,
      reason: "上次移入回收站的操作尚未完成，等待核对",
      paths: [rec.file],
    });
    f.services.db
      .prepare("UPDATE storage_trash_ops SET status='interrupted' WHERE id='op-review'")
      .run();
    snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.pendingReview[0]?.reason).toBe(
      "上次移入回收站结果待核对，该录像已暂停自动清理",
    );

    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);

    const response = await f.app.inject({
      method: "POST",
      url: `/api/v1/settings/storage/review/${rec.id}`,
      headers: HOST,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ resolved: true, reason: null });
    expect(response.json().snapshot.pendingReview).toEqual([]);
    expect(
      f.services.db
        .prepare("SELECT status FROM storage_trash_ops WHERE id='op-review'")
        .get(),
    ).toEqual({ status: "resolved" });

    await f.services.storageCleanup.manualCheck();
    expect(
      f.services.storageCleanup.batchView()?.items.map((item) => item.recordingId),
    ).toEqual([rec.id]);
    const again = await f.app.inject({
      method: "POST",
      url: `/api/v1/settings/storage/review/${rec.id}`,
      headers: HOST,
    });
    expect(again.statusCode).toBe(404);
    expect(again.json().error.code).toBe("RESOURCE_NOT_FOUND");
  });

  it("文件身份不一致时继续保护，恢复原文件后可人工解除", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "p14-protect.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await f.services.storageCleanup.setEnabled(true);
    const backup = path.join(f.directory, "p14-backup.flv");
    await rename(rec.file, backup);
    await writeFile(rec.file, Buffer.alloc(2 * MB, 9));
    insertQuarantineOp(f, rec, "unconfirmed");

    const failed = await f.app.inject({
      method: "POST",
      url: `/api/v1/settings/storage/review/${rec.id}`,
      headers: HOST,
    });
    expect(failed.statusCode).toBe(200);
    expect(failed.json()).toMatchObject({ resolved: false });
    expect(failed.json().reason).toContain("身份或完整性不一致");
    expect(failed.json().snapshot.pendingReview).toHaveLength(1);
    expect(
      f.services.db
        .prepare("SELECT status FROM storage_trash_ops WHERE id='op-review'")
        .get(),
    ).toEqual({ status: "unconfirmed" });
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);

    await rm(rec.file);
    await rename(backup, rec.file);
    const resolved = await f.app.inject({
      method: "POST",
      url: `/api/v1/settings/storage/review/${rec.id}`,
      headers: HOST,
    });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json()).toMatchObject({ resolved: true, reason: null });
    expect(resolved.json().snapshot.pendingReview).toEqual([]);
    await f.services.storageCleanup.manualCheck();
    expect(
      f.services.storageCleanup.batchView()?.items.map((item) => item.recordingId),
    ).toEqual([rec.id]);
  });
});
