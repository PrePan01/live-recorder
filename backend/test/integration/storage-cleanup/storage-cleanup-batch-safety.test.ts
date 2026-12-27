import { confirmGlobalLimit, confirmRoomLimit } from "./storage-cleanup-confirm.js";
import { link, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MB, createStorageFixture, insertClipJob, waitFor, type StorageFixture } from "./storage-cleanup-suite.js";

const fixtures: StorageFixture[] = [];

async function fixture() {
  const created = await createStorageFixture();
  fixtures.push(created);
  return created;
}

afterEach(async () => {
  for (const item of fixtures.splice(0).reverse()) await item.close();
});

async function previewOne(f: StorageFixture, name = "target.flv", sizeMb = 2) {
  await f.services.storageCleanup.setEnabled(true);
  const rec = await f.makeRecording(name, sizeMb, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
  await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
  const batch = f.services.storageCleanup.batchView()!;
  expect(batch.items.map((item) => item.recordingId)).toEqual([rec.id]);
  return { rec, batch };
}

describe("C. 预览批次、倒计时与并发", () => {
  it("C1 到 0 并发 tick 只触发一次执行", async () => {
    const f = await fixture();
    const { batch } = await previewOne(f);
    f.services.db.prepare("UPDATE storage_trash_batches SET remaining_ms=0, last_seen_at=NULL WHERE id=?").run(batch.id);
    const results = await Promise.all([
      f.services.storageCleanup.tick(batch.id),
      f.services.storageCleanup.tick(batch.id),
      f.services.storageCleanup.tick(batch.id),
    ]);
    expect(results[0]?.status).toBe("executing");
    expect(results.filter((item) => item?.status === "executing").length).toBeGreaterThanOrEqual(1);
    await waitFor(() => f.services.storageCleanup.batchView() === null);
    expect(f.trash.calls).toHaveLength(1);
    expect(f.trash.moved).toHaveLength(1);
    const row = f.services.db.prepare("SELECT status FROM storage_trash_batches WHERE id=?").get(batch.id) as { status: string };
    expect(row.status).toBe("completed");
  });

  it("C5 移除全部录像后批次 dismissed，不暂停自动清理且后续不再选中", async () => {
    const f = await fixture();
    const { rec, batch } = await previewOne(f);
    const result = await f.services.storageCleanup.removeBatchItem(batch.id, rec.id);
    expect(result?.status).toBe("dismissed");
    expect(result?.items).toEqual([]);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.batch).toBeNull();
    expect(snapshot.paused).toBe(false);
    expect(snapshot.protected.map((item) => item.recordingId)).toEqual([rec.id]);
    await f.services.storageCleanup.manualCheck();
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
  });

  it("C5 空批次到点直接 dismissed，不暂停清理", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const now = f.clock.iso();
    const policy = (
      f.services.db
        .prepare("SELECT policy_version FROM storage_cleanup_state WHERE id=1")
        .get() as { policy_version: number } | undefined
    )?.policy_version ?? null;
    f.services.db.prepare(
      "INSERT INTO storage_trash_batches(id,created_at,remaining_ms,last_seen_at,status,reason,updated_at,policy_version) VALUES ('empty-batch',?,0,NULL,'pending',NULL,?,?)",
    ).run(now, now, policy);
    const ticked = await f.services.storageCleanup.tick("empty-batch");
    expect(ticked).toBeNull();
    const row = f.services.db.prepare("SELECT status, reason FROM storage_trash_batches WHERE id='empty-batch'").get() as { status: string; reason: string };
    expect(row.status).toBe("dismissed");
    expect(row.reason).toContain("没有需要移走");
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.paused).toBe(false);
    expect(snapshot.batch).toBeNull();
  });

  it("C7 立即执行的并发重复请求只移动一次", async () => {
    const f = await fixture();
    const { batch } = await previewOne(f, "execute-once.flv");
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
    const first = f.services.storageCleanup.executeBatchNow(batch.id);
    const second = f.services.storageCleanup.executeBatchNow(batch.id);
    const [a, b] = await Promise.all([first, second]);
    expect(a?.status).toBe("executing");
    expect(b?.status).toBe("executing");
    release();
    await waitFor(() => f.services.storageCleanup.batchView() === null);
    expect(f.trash.calls).toHaveLength(1);
    expect(f.trash.moved).toHaveLength(1);
    expect(await f.services.storageCleanup.snapshot().then((s) => s.results[0]?.status)).toBe("trashed");
  });

  it("C9 首次移动失败即停止本轮，不再尝试后续录像且不自动重建预览", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec1 = await f.makeRecording("fail-1.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const rec2 = await f.makeRecording("fail-2.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const rec3 = await f.makeRecording("fail-3.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([rec1.id, rec2.id, rec3.id]);
    f.trash.failPaths.add(rec1.file);
    f.trash.failPaths.add(rec2.file);
    f.trash.failReasons.set(rec1.file, "临时读写错误");
    f.trash.failReasons.set(rec2.file, "临时读写错误");
    await f.tickUntilDone(batch.id);
    // 任何一次失败都立即停止本轮：后续录像一个都不能再动。
    expect(f.trash.calls).toHaveLength(1);
    expect(f.trash.moved).toHaveLength(0);
    for (const rec of [rec1, rec2, rec3]) expect(await readFile(rec.file)).toBeTruthy();
    const row = f.services.db.prepare("SELECT status, reason FROM storage_trash_batches WHERE id=?").get(batch.id) as { status: string; reason: string };
    expect(row.status).toBe("completed");
    expect(row.reason).toContain("临时读写错误");
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.batch).toBeNull();
    expect(snapshot.lastReason).toContain("临时读写错误");
    expect(snapshot.results.map((item) => item.status)).toEqual(["not_moved"]);
    expect(snapshot.occupancy.heldBytes).toBe(6 * MB);
  });
});

describe("D. 回收站移动、身份校验与保护", () => {
  it("D2 部分成功后不再重复提交已移走文件，剩余文件保持占用", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("partial.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    const derived = await f.addDerivedFile(rec.id, "partial-derived.mp4", 1);
    f.trash.failPaths.add(derived.file);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    await f.tickUntilDone(batch.id);
    expect(f.trash.moved).toHaveLength(1);
    expect(await readFile(derived.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(1 * MB);
    expect(snapshot.occupancy.pendingTrashBytes).toBe(2 * MB);
    const current = f.services.recordings.get(rec.id)!;
    expect(current.trash).toMatchObject({ status: "partial", movedFiles: [rec.file] });
    await f.services.storageCleanup.manualCheck();
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.moved).toHaveLength(1);
    expect(f.trash.calls.map(files => files.map(file => file.path))).toEqual([[rec.file], [derived.file]]);
  });

  it("D3 预览后文件大小变化时拒绝移动并记录 not_moved", async () => {
    const f = await fixture();
    const { rec, batch } = await previewOne(f, "size-changed.flv");
    await writeFile(rec.file, Buffer.alloc(3 * MB, 9));
    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.results[0]).toMatchObject({ status: "not_moved", recordingTitle: "size-changed.flv" });
    expect(snapshot.results[0]?.reason).toContain("身份或位置已变化");
    // Identity cannot be confirmed, so it must not keep re-entering previews.
    expect(snapshot.batch).toBeNull();
    await f.services.storageCleanup.manualCheck();
    expect(f.services.storageCleanup.batchView()).toBeNull();
  });

  it("D3 预览后路径变成符号链接时拒绝移动", async () => {
    if (process.platform === "win32") return;
    const f = await fixture();
    const { rec, batch } = await previewOne(f, "symlink.flv");
    const backup = path.join(f.directory, "symlink-backup.flv");
    await rename(rec.file, backup);
    await symlink(backup, rec.file);
    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(backup)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.results[0]?.reason).toContain("身份或位置已变化");
  });

  it("D3 预览后出现硬链接时拒绝移动", async () => {
    const f = await fixture();
    const { rec, batch } = await previewOne(f, "hardlink.flv");
    const extra = path.join(f.directory, "hardlink-extra.flv");
    await link(rec.file, extra);
    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
    expect(await readFile(extra)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.results[0]?.reason).toContain("身份或位置已变化");
  });

  it("D3 预览后原路径被目录占用时拒绝移动", async () => {
    const f = await fixture();
    const { rec, batch } = await previewOne(f, "directory.flv");
    await rm(rec.file);
    await mkdir(rec.file);
    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(0);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.results[0]?.status).toBe("not_moved");
    expect(snapshot.results[0]?.reason).toContain("身份或位置已变化");
  });

  it("D3 预览后录像组新增文件时整组拒绝移动", async () => {
    const f = await fixture();
    const { rec, batch } = await previewOne(f, "group-changed.flv");
    const added = await f.addDerivedFile(rec.id, "group-changed.mp4", 1);
    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
    expect(await readFile(added.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.results[0]?.reason).toContain("与预告时不一致");
  });

  it("D3 预览后文件被删除时记录缺失且不移动任何文件", async () => {
    const f = await fixture();
    const { rec, batch } = await previewOne(f, "gone.flv");
    await rm(rec.file);
    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(0);
    const manifest = f.services.recordingFiles.manifestEntries(rec.id);
    expect(manifest[0]?.state).toBe("missing");
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.results[0]?.reason).toContain("已不在原位置");
    expect(snapshot.occupancy.heldBytes).toBe(0);
  });

  type TaskCase = {
    name: string;
    apply: (f: StorageFixture, rec: { id: string; file: string }) => Promise<void> | void;
    reason: string;
    verify?: (f: StorageFixture, rec: { id: string }) => void;
  };

  const taskCases: TaskCase[] = [
    {
      name: "pipelineStatus=queued",
      apply: (f, rec) => { f.services.db.prepare("UPDATE recordings SET pipeline_status='queued' WHERE id=?").run(rec.id); },
      reason: "录像正在处理",
    },
    {
      name: "pipelineStatus=running",
      apply: (f, rec) => { f.services.db.prepare("UPDATE recordings SET pipeline_status='running' WHERE id=?").run(rec.id); },
      reason: "录像正在处理",
    },
    {
      name: "pipeline_runs=queued",
      apply: (f, rec) => {
        f.services.db.prepare("INSERT INTO pipeline_runs(id,recording_id,config_snapshot,status) VALUES ('run-q',?,'{}','queued')").run(rec.id);
      },
      reason: "任务使用",
      verify: (f) => {
        expect(f.services.db.prepare("SELECT status FROM pipeline_runs WHERE id='run-q'").get()).toEqual({ status: "queued" });
      },
    },
    {
      name: "pipeline_runs=running",
      apply: (f, rec) => {
        f.services.db.prepare("INSERT INTO pipeline_runs(id,recording_id,config_snapshot,status) VALUES ('run-r',?,'{}','running')").run(rec.id);
      },
      reason: "任务使用",
      verify: (f) => {
        expect(f.services.db.prepare("SELECT status FROM pipeline_runs WHERE id='run-r'").get()).toEqual({ status: "running" });
      },
    },
    {
      name: "highlightExportPending",
      apply: (f, rec) => { f.services.db.prepare("UPDATE recordings SET highlight_export_pending=1 WHERE id=?").run(rec.id); },
      reason: "任务使用",
    },
    {
      name: "upload queued",
      apply: (f, rec) => {
        f.services.uploader.uploadRepo.create({ recordingId: rec.id, idempotencyKey: "upload-queued" });
      },
      reason: "任务使用",
      verify: (f) => {
        expect(f.services.db.prepare("SELECT status FROM upload_jobs WHERE idempotency_key='upload-queued'").get()).toEqual({ status: "queued" });
      },
    },
    {
      name: "upload running",
      apply: (f, rec) => {
        const job = f.services.uploader.uploadRepo.create({ recordingId: rec.id, idempotencyKey: "upload-running" })!;
        f.services.uploader.uploadRepo.update(job.id, { status: "running" });
      },
      reason: "任务使用",
      verify: (f) => {
        expect(f.services.db.prepare("SELECT status FROM upload_jobs WHERE idempotency_key='upload-running'").get()).toEqual({ status: "running" });
      },
    },
    {
      name: "upload unconfirmed",
      apply: (f, rec) => {
        const job = f.services.uploader.uploadRepo.create({ recordingId: rec.id, idempotencyKey: "upload-unconfirmed" })!;
        f.services.uploader.uploadRepo.update(job.id, { status: "unconfirmed" });
      },
      reason: "任务使用",
      verify: (f) => {
        expect(f.services.db.prepare("SELECT status, unconfirmed FROM upload_jobs WHERE idempotency_key='upload-unconfirmed'").get()).toEqual({ status: "failed", unconfirmed: 1 });
      },
    },
    {
      name: "clip queued",
      apply: (f, rec) => insertClipJob(f.services, rec.id, "queued", "clip-q"),
      reason: "任务使用",
      verify: (f) => {
        expect(f.services.db.prepare("SELECT state FROM clip_queue WHERE id='clip-q'").get()).toEqual({ state: "queued" });
      },
    },
    {
      name: "clip running",
      apply: (f, rec) => insertClipJob(f.services, rec.id, "running", "clip-r"),
      reason: "任务使用",
      verify: (f) => {
        expect(f.services.db.prepare("SELECT state FROM clip_queue WHERE id='clip-r'").get()).toEqual({ state: "running" });
      },
    },
    {
      name: "clip cancelling",
      apply: (f, rec) => insertClipJob(f.services, rec.id, "cancelling", "clip-c"),
      reason: "任务使用",
      verify: (f) => {
        expect(f.services.db.prepare("SELECT state FROM clip_queue WHERE id='clip-c'").get()).toEqual({ state: "cancelling" });
      },
    },
    {
      name: "protected",
      apply: (f, rec) => {
        f.services.db.prepare("INSERT INTO storage_protected(recording_id, created_at) VALUES (?, ?)").run(rec.id, "2026-08-27T02:00:00.000Z");
      },
      reason: "受保护",
    },
    {
      name: "state changed",
      apply: (f, rec) => { f.services.db.prepare("UPDATE recordings SET state='recording' WHERE id=?").run(rec.id); },
      reason: "不可自动移走",
    },
    {
      name: "endedAt cleared",
      apply: (f, rec) => { f.services.db.prepare("UPDATE recordings SET ended_at=NULL WHERE id=?").run(rec.id); },
      reason: "不可自动移走",
    },
    {
      name: "file occupied by other recording",
      apply: async (f, rec) => {
        const other = await f.makeRecording("other-owner.flv", 1, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
        f.services.db.prepare("UPDATE recordings SET file_path=? WHERE id=?").run(rec.file, other.id);
      },
      reason: "其他录像占用",
    },
    {
      name: "recording file active",
      apply: (f) => { f.services.recordingFiles.isActive = () => true; },
      reason: "录像正在使用中",
    },
  ];

  it.each(taskCases)("D4 预览后任务占用/状态变化保护：$name", async (item) => {
    const f = await fixture();
    const { rec, batch } = await previewOne(f, "protected-" + item.name.replace(/[^a-z0-9]+/gi, "-") + ".flv");
    await item.apply(f, rec);
    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.results[0]).toMatchObject({ status: "not_moved", recordingId: rec.id });
    expect(snapshot.results[0]?.reason).toContain(item.reason);
    expect(snapshot.batch).toBeNull();
    item.verify?.(f, rec);
  });

  it("D5 预览后原生回收站助手不可用：不移动文件并按条记录 not_moved", async () => {
    const f = await fixture();
    const { rec, batch } = await previewOne(f, "native-gone.flv");
    f.trash.unavailable = "本机回收站助手版本不匹配";
    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.native.available).toBe(false);
    expect(snapshot.lastReason).toContain("版本不匹配");
    const row = snapshot.results[0];
    expect(row).toMatchObject({
      status: "not_moved",
      recordingId: rec.id,
      movedFiles: 0,
      totalFiles: 1,
    });
    expect(row?.reason).toContain("版本不匹配");
    expect(snapshot.batch).toBeNull();
    expect(f.services.recordings.get(rec.id)?.trash).toBeUndefined();
  });

  it("D7 原生返回 unsupported 立即停止本轮并保留文件", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec1 = await f.makeRecording("unsupported-1.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const rec2 = await f.makeRecording("unsupported-2.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    f.trash.failures.set(rec1.file, { status: "unsupported", reason: "network volume recycle bin unsupported" });
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch.items).toHaveLength(2);
    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(1);
    expect(f.trash.calls[0]?.map((file) => file.path)).toEqual([rec1.file]);
    expect(await readFile(rec1.file)).toBeTruthy();
    expect(await readFile(rec2.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.lastReason).toContain("network volume");
    expect(snapshot.results[0]).toMatchObject({ status: "not_moved", recordingId: rec1.id });
    expect(snapshot.batch).toBeNull();
  });

  it("D9 部分成功后恢复原文件：身份校验通过后重新计入占用并回滚清理标记", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("restore-partial.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    const derived = await f.addDerivedFile(rec.id, "restore-partial.mp4", 1);
    f.trash.failPaths.add(derived.file);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    await f.tickUntilDone(batch.id);
    expect(f.services.recordings.get(rec.id)?.trash?.status).toBe("partial");
    const movedTo = f.trash.targets.get(rec.file)!;
    await rename(movedTo, rec.file);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(3 * MB);
    expect(snapshot.occupancy.pendingTrashBytes).toBe(0);
    expect(f.services.recordings.get(rec.id)?.trash).toBeUndefined();
    const manifest = f.services.recordingFiles.manifestEntries(rec.id).find((row) => row.path === rec.file);
    expect(manifest?.state).toBe("present");
    expect(snapshot.results[0]?.status).toBe("partial");
  });
});
