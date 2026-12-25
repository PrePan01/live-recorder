import { confirmGlobalLimit, confirmRoomLimit } from "./storage-cleanup-confirm.js";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../../src/api/server.js";
import { buildServices } from "../../../src/core/services.js";
import { MB, HOST, FakeTrash, createStorageFixture, waitFor, type StorageFixture } from "./storage-cleanup-suite.js";

const fixtures: StorageFixture[] = [];

async function fixture(options: { fileBacked?: boolean } = {}) {
  const created = await createStorageFixture(options);
  fixtures.push(created);
  return created;
}

async function openAgain(f: StorageFixture) {
  await f.app.close();
  const trash = new FakeTrash(f.temporary);
  const services = buildServices({ dbPath: f.dbPath, clock: f.clock });
  services.storageCleanup.setNative(trash);
  const { app } = buildApp(services);
  return { services, app, trash };
}

afterEach(async () => {
  for (const item of fixtures.splice(0).reverse()) {
    await item.app.close().catch(() => undefined);
    await rm(item.temporary, { recursive: true, force: true });
  }
});

describe("A. 总开关与触发", () => {
  it("A1 全新数据库默认关闭、未暂停且没有批次", async () => {
    const f = await fixture();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.paused).toBe(false);
    expect(snapshot.batch).toBeNull();
    expect(snapshot.results).toEqual([]);
    expect(snapshot.lastReason).toBeNull();
  });

  it("A2 关闭状态下事件、手动检查和周期评估都不创建批次或结果", async () => {
    const f = await fixture();
    const rec = await f.makeRecording("off.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
    expect(f.services.storageCleanup.batchView()).toBeNull();

    const recording = f.services.recordings.get(rec.id)!;
    f.services.events.emit({ type: "recording:updated", data: recording });
    f.services.events.emit({ type: "recording:deleted", data: { id: rec.id } as never });
    f.services.events.emit({ type: "pipeline:updated", data: { recordingId: rec.id } as never });
    f.services.events.emit({ type: "upload:updated", data: { recordingId: rec.id } as never });
    f.services.events.emit({ type: "clip-queue:updated", data: { recordingId: rec.id } });
    await new Promise((resolve) => setTimeout(resolve, 700));

    const checked = await f.services.storageCleanup.manualCheck();
    expect(checked.enabled).toBe(false);
    expect(checked.batch).toBeNull();
    expect(checked.results).toEqual([]);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.moved).toHaveLength(0);
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
  });

  it("A3 关闭状态下保存/清空全局和直播间上限只持久化策略并取消关联预览", async () => {
    const f = await fixture();
    const rec = await f.makeRecording("policy.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    for (const confirm of [false, true]) {
      const globalResult = await f.services.storageCleanup.updateGlobalLimit(1 * MB, confirm);
      expect(globalResult.status).toBe("saved");
      if (globalResult.status === "saved") {
        expect(globalResult.snapshot.enabled).toBe(false);
        expect(globalResult.snapshot.batch).toBeNull();
      }
      expect(f.services.storageCleanup.globalLimit()).toBe(1 * MB);
      const roomResult = await f.services.storageCleanup.updateRoomLimit(f.roomId, 1 * MB, confirm);
      expect(roomResult.status).toBe("saved");
      expect(f.services.storageCleanup.roomLimit(f.roomId)).toBe(1 * MB);
    }
    const cleared = await f.services.storageCleanup.updateRoomLimit(f.roomId, 0, false);
    expect(cleared.status).toBe("saved");
    expect(f.services.storageCleanup.roomLimit(f.roomId)).toBe(0);
    const clearedGlobal = await f.services.storageCleanup.updateGlobalLimit(0, false);
    expect(clearedGlobal.status).toBe("saved");
    expect(f.services.storageCleanup.globalLimit()).toBe(0);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.batch).toBeNull();
    expect(snapshot.results).toEqual([]);
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
  });

  async function stalePending(f: StorageFixture, name = "stale.flv") {
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording(name, 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch).not.toBeNull();
    f.services.db.prepare("UPDATE storage_cleanup_state SET enabled=0 WHERE id=1").run();
    return { rec, batch };
  }

  it("A4 关闭状态下 execute/tick/resume 都不执行移动，并取消残留待处理批次", async () => {
    const f = await fixture();
    const { rec, batch } = await stalePending(f);
    await expect(f.services.storageCleanup.executeBatchNow(batch.id)).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    expect(f.services.storageCleanup.batchView()).toBeNull();
    const row = f.services.db.prepare("SELECT status, reason FROM storage_trash_batches WHERE id=?").get(batch.id) as { status: string; reason: string };
    expect(row.status).toBe("cancelled");
    expect(row.reason).toContain("关闭");
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();

    const again = await stalePending(f, "stale-tick.flv");
    const ticked = await f.services.storageCleanup.tick(again.batch.id);
    expect(ticked).toBeNull();
    expect(f.services.storageCleanup.batchView()).toBeNull();

    const resumedFixture = await fixture();
    const resumedCase = await stalePending(resumedFixture);
    const snapshot = await resumedFixture.services.storageCleanup.resume();
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.batch).toBeNull();
    expect(f.trash.moved).toHaveLength(0);
    expect(resumedFixture.trash.moved).toHaveLength(0);
    expect(await readFile(resumedCase.rec.file)).toBeTruthy();
  });

  it("A5 开启开关时清除暂停状态并按已保存上限生成 60 秒预览", async () => {
    const f = await fixture();
    const rec = await f.makeRecording("enable.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await f.services.storageCleanup.setEnabled(false);
    await f.services.storageCleanup.pause();
    expect((await f.services.storageCleanup.snapshot()).paused).toBe(true);
    await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);

    const snapshot = await f.services.storageCleanup.setEnabled(true);
    expect(snapshot.enabled).toBe(true);
    expect(snapshot.paused).toBe(false);
    expect(snapshot.batch?.items.map((item) => item.recordingId)).toEqual([rec.id]);
    expect(snapshot.batch?.remainingMs).toBe(60_000);
    expect(f.trash.calls).toHaveLength(0);
  });

  it("A6 关闭开关取消待处理批次并保留上限、受保护和历史结果", async () => {
    const f = await fixture();
    const rec = await f.makeRecording("preserve.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    f.services.db.prepare("INSERT OR IGNORE INTO storage_protected(recording_id, created_at) VALUES (?, ?)").run(rec.id, "2026-08-27T02:00:00.000Z");
    f.services.db.prepare(
      `INSERT INTO storage_cleanup_results
       (id,batch_id,recording_id,room_id,status,moved_files,total_files,moved_bytes,reason,recording_title,room_name,file_names,created_at)
       VALUES ('result-keep',NULL,?,?,'trashed',1,1,?,NULL,'历史录像','测试直播间','["history.flv"]','2026-08-27T03:00:00.000Z')`,
    ).run(rec.id, f.roomId, rec.size);
    const pending = f.services.storageCleanup.batchView()!;
    const snapshot = await f.services.storageCleanup.setEnabled(false);
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.batch).toBeNull();
    expect(snapshot.global.limitBytes).toBe(1 * MB);
    expect(snapshot.protected.map((item) => item.recordingId)).toEqual([rec.id]);
    expect(snapshot.results.map((item) => item.id)).toEqual(["result-keep"]);
    const row = f.services.db.prepare("SELECT status FROM storage_trash_batches WHERE id=?").get(pending.id) as { status: string };
    expect(row.status).toBe("cancelled");
    expect(f.trash.calls).toHaveLength(0);
  });

  async function gatedBatch(f: StorageFixture) {
    await f.services.storageCleanup.setEnabled(true);
    const first = await f.makeRecording("stop-first.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const firstDerived = await f.addDerivedFile(first.id, "stop-first-derived.mp4", 1);
    const second = await f.makeRecording("stop-second.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    const secondDerived = await f.addDerivedFile(second.id, "stop-second-derived.mp4", 1);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([first.id, second.id]);
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = f.trash.move.bind(f.trash);
    let calls = 0;
    f.trash.move = async (files) => {
      calls += 1;
      if (calls === 1) {
        markStarted();
        await gate;
      }
      return original(files);
    };
    return { first, firstDerived, second, secondDerived, batch, started, release };
  }

  it("A7 执行中关闭开关：当前录像组完成后停止，后续录像文件保持原位", async () => {
    const f = await fixture();
    const g = await gatedBatch(f);
    const executing = await f.services.storageCleanup.executeBatchNow(g.batch.id);
    expect(executing?.status).toBe("executing");
    await g.started;
    const disabled = await f.services.storageCleanup.setEnabled(false);
    expect(disabled.enabled).toBe(false);
    g.release();
    await waitFor(() => f.services.storageCleanup.batchView() === null);
    expect(f.trash.calls).toHaveLength(1);
    expect(f.trash.moved.map((item) => item.path).sort()).toEqual([g.first.file, g.firstDerived.file].sort());
    await expect(readFile(g.first.file)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(g.firstDerived.file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(g.second.file)).toBeTruthy();
    expect(await readFile(g.secondDerived.file)).toBeTruthy();
    const row = f.services.db.prepare("SELECT status, reason FROM storage_trash_batches WHERE id=?").get(g.batch.id) as { status: string; reason: string };
    expect(row.status).toBe("completed");
    expect(row.reason).toContain("自动清理已关闭");
    expect(f.services.recordings.get(g.first.id)?.trash?.status).toBe("complete");
    expect(f.services.recordings.get(g.second.id)?.trash).toBeUndefined();
  });

  it("A7 执行中关闭后立即重新开启也不会恢复本轮剩余录像", async () => {
    const f = await fixture();
    const g = await gatedBatch(f);
    await f.services.storageCleanup.executeBatchNow(g.batch.id);
    await g.started;
    await f.services.storageCleanup.setEnabled(false);
    await f.services.storageCleanup.setEnabled(true);
    g.release();
    await waitFor(() => f.services.storageCleanup.batchView() === null);
    expect(f.trash.calls).toHaveLength(1);
    expect(await readFile(g.second.file)).toBeTruthy();
    expect(f.services.recordings.get(g.second.id)?.trash).toBeUndefined();
  });

  it("A8 多次开关切换完整保留手动配置、受保护录像与历史结果", async () => {
    const f = await fixture();
    const rec = await f.makeRecording("toggle.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    await f.services.storageCleanup.removeBatchItem(batch.id, rec.id);
    f.services.db.prepare(
      `INSERT INTO storage_cleanup_results
       (id,batch_id,recording_id,room_id,status,moved_files,total_files,moved_bytes,reason,recording_title,room_name,file_names,created_at)
       VALUES ('toggle-result',NULL,?,?,'trashed',1,1,?,NULL,'切换结果','测试直播间','["toggle.flv"]','2026-08-27T03:00:00.000Z')`,
    ).run(rec.id, f.roomId, rec.size);
    for (let i = 0; i < 3; i += 1) {
      const disabled = await f.services.storageCleanup.setEnabled(false);
      expect(disabled.enabled).toBe(false);
      expect(disabled.global.limitBytes).toBe(1 * MB);
      expect(disabled.protected.map((item) => item.recordingId)).toContain(rec.id);
      expect(disabled.results.map((item) => item.id)).toContain("toggle-result");
      expect(disabled.batch).toBeNull();
      const enabled = await f.services.storageCleanup.setEnabled(true);
      expect(enabled.enabled).toBe(true);
      expect(enabled.global.limitBytes).toBe(1 * MB);
      expect(enabled.protected.map((item) => item.recordingId)).toContain(rec.id);
      expect(enabled.results.map((item) => item.id)).toContain("toggle-result");
      expect(enabled.batch).toBeNull();
    }
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
  });

  it("A9 非法启用参数返回 422 且不改变状态", async () => {
    const f = await fixture();
    const invalidBodies: unknown[] = [
      {},
      { enabled: null },
      { enabled: "true" },
      { enabled: 1 },
      { enabled: {} },
      { enabled: [] },
    ];
    for (const payload of invalidBodies) {
      const response = await f.app.inject({
        method: "PUT",
        url: "/api/v1/settings/storage/enabled",
        headers: HOST,
        payload: payload as Record<string, unknown>,
      });
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe("CONFIG_INVALID");
      expect(response.json().error.message).toContain("启用状态");
    }
    const noBody = await f.app.inject({ method: "PUT", url: "/api/v1/settings/storage/enabled", headers: HOST });
    expect(noBody.statusCode).toBe(422);
    expect((await f.services.storageCleanup.snapshot()).enabled).toBe(false);
  });

  it("A10 关闭状态服务重启后仍保持关闭且不清理，开启后重新评估", async () => {
    const f = await fixture({ fileBacked: true });
    const rec = await f.makeRecording("restart-off.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
    const reopened = await openAgain(f);
    fixtures.push({ ...f, app: reopened.app, services: reopened.services, trash: reopened.trash });
    await waitFor(async () => (await reopened.services.storageCleanup.snapshot()).native.available);
    let snapshot = await reopened.services.storageCleanup.snapshot();
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.batch).toBeNull();
    expect(snapshot.global.limitBytes).toBe(1 * MB);
    expect(await readFile(rec.file)).toBeTruthy();
    await reopened.services.storageCleanup.manualCheck();
    expect(reopened.trash.moved).toHaveLength(0);

    snapshot = await reopened.services.storageCleanup.setEnabled(true);
    expect(snapshot.batch?.items.map((item) => item.recordingId)).toEqual([rec.id]);
  });

  it("A10 开启状态服务重启后保留开启并按上限生成新的预览", async () => {
    const f = await fixture({ fileBacked: true });
    const rec = await f.makeRecording("restart-on.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const oldBatch = f.services.storageCleanup.batchView()!;
    const reopened = await openAgain(f);
    fixtures.push({ ...f, app: reopened.app, services: reopened.services, trash: reopened.trash });
    await waitFor(() => {
      const row = reopened.services.db.prepare("SELECT status FROM storage_trash_batches WHERE id=?").get(oldBatch.id) as { status: string } | undefined;
      const batch = reopened.services.storageCleanup.batchView();
      return row?.status === "cancelled" && Boolean(batch) && batch!.id !== oldBatch.id;
    });
    const snapshot = await reopened.services.storageCleanup.snapshot();
    expect(snapshot.enabled).toBe(true);
    expect(snapshot.batch?.status).toBe("pending");
    expect(snapshot.batch?.remainingMs).toBe(60_000);
    expect(snapshot.batch?.items.map((item) => item.recordingId)).toEqual([rec.id]);
    expect(reopened.trash.moved).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
  });
});

describe("B. 存储上限、占用与校验", () => {
  it("B1 拒绝非法上限并保持原设置", async () => {
    const f = await fixture();
    await f.services.storageCleanup.updateGlobalLimit(5 * MB, false);
    const invalid: unknown[] = [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "1024", null, undefined];
    for (const value of invalid) {
      await expect(f.services.storageCleanup.updateGlobalLimit(value, false)).rejects.toMatchObject({ code: "CONFIG_INVALID" });
      const response = await f.app.inject({
        method: "PUT",
        url: "/api/v1/settings/storage/limits/global",
        headers: HOST,
        payload: { limitBytes: value },
      });
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe("CONFIG_INVALID");
    }
    const badConfirm = await f.app.inject({
      method: "PUT",
      url: "/api/v1/settings/storage/limits/global",
      headers: HOST,
      payload: { limitBytes: MB, confirm: "yes" },
    });
    expect(badConfirm.statusCode).toBe(422);
    expect(f.services.storageCleanup.globalLimit()).toBe(5 * MB);
  });

  it("B2 房间上限优先、全局上限兜底，0 不屏蔽另一端", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const roomB = f.services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/5678",
      displayName: "另一房间",
    }).id;
    const a = await f.makeRecording("a.flv", 4, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const b = await f.makeRecording("b.flv", 4, "2026-08-24T00:00:00.000Z", "2026-08-24T01:00:00.000Z", { roomId: roomB, roomName: "另一房间" });
    await f.services.storageCleanup.updateRoomLimit(f.roomId, 1 * MB, false);
    await confirmRoomLimit(f.services.storageCleanup, f.roomId, 1 * MB);
    let batch = f.services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([a.id]);
    expect(batch.items[0]?.hitScope).toBe("room:" + f.roomId);
    expect(batch.items.map((item) => item.recordingId)).not.toContain(b.id);

    await f.services.storageCleanup.updateRoomLimit(f.roomId, 0, false);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    batch = f.services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([b.id, a.id]);
    expect(batch.items.every((item) => item.hitScope === "global")).toBe(true);
  });

  it("B3/B4 下调上限需确认，候选准确；确认后保存、取消旧预览并排除受保护录像", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec1 = await f.makeRecording("old.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const rec2 = await f.makeRecording("mid.flv", 3, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const rec3 = await f.makeRecording("new.flv", 4, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");

    const preview = await f.services.storageCleanup.updateGlobalLimit(5 * MB, false);
    expect(preview.status).toBe("confirmation_required");
    if (preview.status === "confirmation_required") {
      expect(preview.candidateCount).toBe(2);
      expect(preview.candidateBytes).toBe(5 * MB);
      expect(preview.candidates.map((item) => item.recordingId)).toEqual([rec1.id, rec2.id]);
    }
    expect(f.services.storageCleanup.globalLimit()).toBe(0);
    expect(f.services.storageCleanup.batchView()).toBeNull();

    const oldPreview = await confirmGlobalLimit(f.services.storageCleanup, 8 * MB);
    expect(oldPreview.status).toBe("saved");
    const oldBatch = f.services.storageCleanup.batchView()!;
    expect(oldBatch.items.map((item) => item.recordingId)).toEqual([rec1.id]);

    f.services.db.prepare("INSERT INTO storage_protected(recording_id, created_at) VALUES (?, ?)").run(rec1.id, "2026-08-27T02:00:00.000Z");
    const nextPreview = await f.services.storageCleanup.updateGlobalLimit(3 * MB, false);
    expect(nextPreview.status).toBe("confirmation_required");
    if (nextPreview.status === "confirmation_required") {
      expect(nextPreview.candidates.map((item) => item.recordingId)).toEqual([rec2.id, rec3.id]);
      expect(nextPreview.candidateBytes).toBe(7 * MB);
    }
    const saved = await confirmGlobalLimit(f.services.storageCleanup, 3 * MB);
    expect(saved.status).toBe("saved");
    if (saved.status === "saved") {
      expect(saved.snapshot.global.limitBytes).toBe(3 * MB);
      expect(saved.snapshot.batch?.items.map((item) => item.recordingId)).toEqual([rec2.id, rec3.id]);
      expect(saved.snapshot.protected.map((item) => item.recordingId)).toContain(rec1.id);
    }
    const oldRow = f.services.db.prepare("SELECT status, reason FROM storage_trash_batches WHERE id=?").get(oldBatch.id) as { status: string; reason: string };
    expect(oldRow.status).toBe("cancelled");
    expect(oldRow.reason).toContain("存储策略已更新");
    for (const rec of [rec1, rec2, rec3]) expect(await readFile(rec.file)).toBeTruthy();
    expect(f.trash.calls).toHaveLength(0);
  });

  it("B5 清空或提高上限立即保存、取消受影响预览且不移动文件", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("clear.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await confirmRoomLimit(f.services.storageCleanup, f.roomId, 1 * MB);
    const roomBatch = f.services.storageCleanup.batchView()!;
    expect(roomBatch.items[0]?.hitScope).toBe("room:" + f.roomId);

    const raised = await f.services.storageCleanup.updateGlobalLimit(100 * MB, false);
    expect(raised.status).toBe("saved");
    expect(f.services.storageCleanup.batchView()).toBeNull();
    const roomRow = f.services.db.prepare("SELECT status FROM storage_trash_batches WHERE id=?").get(roomBatch.id) as { status: string };
    expect(roomRow.status).toBe("cancelled");

    await confirmRoomLimit(f.services.storageCleanup, f.roomId, 1 * MB);
    expect(f.services.storageCleanup.batchView()).not.toBeNull();
    const cleared = await f.services.storageCleanup.updateRoomLimit(f.roomId, 0, false);
    expect(cleared.status).toBe("saved");
    expect(f.services.storageCleanup.roomLimit(f.roomId)).toBe(0);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    // Switching the room to 不自动清理 protects files already scheduled there.
    expect((await f.services.storageCleanup.snapshot()).protected.map((item) => item.recordingId)).toContain(rec.id);

    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    const globalCleared = await f.services.storageCleanup.updateGlobalLimit(0, false);
    expect(globalCleared.status).toBe("saved");
    expect(f.services.storageCleanup.globalLimit()).toBe(0);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
  });

  it("B5b 暂停预览中已触发的直播间文件在改为不自动清理后取消并转为保护", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("room-preview-clear.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await confirmRoomLimit(f.services.storageCleanup, f.roomId, 1 * MB);
    expect(f.services.storageCleanup.batchView()?.items.map((item) => item.recordingId)).toEqual([rec.id]);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    expect(f.services.storageCleanup.batchView()?.items.map((item) => item.recordingId)).toEqual([rec.id]);
    await f.services.storageCleanup.pause();

    const paused = await f.services.storageCleanup.snapshot();
    expect(paused.paused).toBe(true);
    expect(paused.preview.map((item) => item.recordingId)).toEqual([rec.id]);

    const cleared = await f.services.storageCleanup.updateRoomLimit(f.roomId, 0, false);
    expect(cleared.status).toBe("saved");
    if (cleared.status === "saved") {
      expect(cleared.snapshot.preview).toEqual([]);
      expect(cleared.snapshot.protected.map((item) => item.recordingId)).toEqual([rec.id]);
    }
    expect(await readFile(rec.file)).toBeTruthy();
    expect(f.trash.calls).toHaveLength(0);
  });

  it("B6 更新不存在的直播间上限返回 404 且状态不变", async () => {
    const f = await fixture();
    await f.services.storageCleanup.updateGlobalLimit(5 * MB, false);
    const response = await f.app.inject({
      method: "PUT",
      url: "/api/v1/settings/storage/rooms/room_missing/limit",
      headers: HOST,
      payload: { limitBytes: MB, confirm: false },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe("RESOURCE_NOT_FOUND");
    expect(f.services.storageCleanup.globalLimit()).toBe(5 * MB);
    expect(f.services.db.prepare("SELECT COUNT(*) AS c FROM storage_limits").get()).toEqual({ c: 1 });
  });

  it("B7 占用统计准确区分已完成、录制中、暂不可用和待清理", async () => {
    const f = await fixture();
    const completed = await f.makeRecording("completed.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const unavailable = await f.makeRecording("unavailable.flv", 3, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    // Simulate a temporarily unavailable path (offline/IO error) whose lstat
    // fails with ENOTDIR instead of confirming deletion (ENOENT).
    const blocker = path.join(f.directory, "unavailable-parent");
    await writeFile(blocker, "blocker");
    const unavailablePath = path.join(blocker, "unavailable.flv");
    await rm(unavailable.file);
    f.services.db.prepare("UPDATE recording_video_files SET path=? WHERE recording_id=?").run(unavailablePath, unavailable.id);
    f.services.db.prepare("UPDATE recordings SET file_path=? WHERE id=?").run(unavailablePath, unavailable.id);

    const pendingTrash = await f.makeRecording("pending-trash.flv", 4, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await rm(pendingTrash.file);
    f.services.db.prepare("UPDATE recording_video_files SET state='trashed', moved_at=? WHERE recording_id=? AND path=?").run("2026-08-27T02:00:00.000Z", pendingTrash.id, pendingTrash.file);

    const recordingFile = path.join(f.directory, "recording.flv");
    await writeFile(recordingFile, Buffer.alloc(1 * MB, 7));
    const activeRow = f.services.recordings.create({
      roomId: f.roomId,
      roomName: f.roomName,
      platform: "bilibili",
      streamSessionId: null,
      streamTitle: "recording.flv",
    });
    f.services.recordings.update(activeRow.id, {
      state: "recording",
      filePath: recordingFile,
      fileSizeBytes: 1 * MB,
      startedAt: "2026-08-28T00:00:00.000Z",
    });
    await f.services.recordingFiles.settle(activeRow.id);

    const missingState = await f.makeRecording("missing-state.flv", 5, "2026-08-24T00:00:00.000Z", "2026-08-24T01:00:00.000Z");
    await rm(missingState.file);
    f.services.db.prepare("UPDATE recording_video_files SET state='missing' WHERE recording_id=?").run(missingState.id);

    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy).toMatchObject({
      heldBytes: 6 * MB,
      completedBytes: 2 * MB,
      recordingBytes: 1 * MB,
      unavailableBytes: 3 * MB,
      pendingTrashBytes: 4 * MB,
      files: 3,
    });
    expect(snapshot.global.occupiedBytes).toBe(6 * MB);
    expect(snapshot.rooms[0]?.occupiedBytes).toBe(6 * MB);
    expect(await readFile(completed.file)).toBeTruthy();
  });
});
