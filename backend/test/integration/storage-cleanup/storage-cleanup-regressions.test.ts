import { confirmGlobalLimit, confirmRoomLimit } from "./storage-cleanup-confirm.js";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordingSpoolDirectory } from "../../../src/recorder/buffered-writer.js";
import {
  MB,
  createStorageFixture,
  waitFor,
  type StorageFixture,
} from "./storage-cleanup-suite.js";

const fixtures: StorageFixture[] = [];
const spoolDirectories: string[] = [];

async function fixture() {
  const created = await createStorageFixture();
  fixtures.push(created);
  return created;
}

function previewFingerprint(
  f: StorageFixture,
  batchId: string,
  recordingId: string,
): string | undefined {
  const row = f.services.db
    .prepare(
      "SELECT files FROM storage_trash_batch_items WHERE batch_id=? AND recording_id=?",
    )
    .get(batchId, recordingId) as { files: string } | undefined;
  if (!row) return undefined;
  const files = JSON.parse(row.files) as Array<{ fingerprint?: string }>;
  return files[0]?.fingerprint;
}

async function addPendingSpool(f: StorageFixture, file: string) {
  const directory = recordingSpoolDirectory(
    f.services.recordingBufferDirectory,
    file,
  );
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "0-11111111-1111-1111-1111-111111111111.buffer"),
    Buffer.from("pending-buffer"),
  );
  spoolDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of spoolDirectories.splice(0).reverse()) {
    await rm(directory, { recursive: true, force: true });
  }
  for (const item of fixtures.splice(0).reverse()) await item.close();
});

describe("R1 占用已降到上限以内时执行前重算并保留录像", () => {
  it("全局上限：倒计时期间手动删除其他录像后不再移走预告录像", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const a = await f.makeRecording(
      "r1-global-a.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const b = await f.makeRecording(
      "r1-global-b.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await confirmGlobalLimit(f.services.storageCleanup, 3 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([a.id]);

    await rm(b.file);
    await f.tickUntilDone(batch.id);

    expect(f.trash.calls).toHaveLength(0);
    expect(f.trash.moved).toHaveLength(0);
    expect(await readFile(a.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(2 * MB);
    expect(snapshot.results[0]).toMatchObject({
      recordingId: a.id,
      status: "not_moved",
      movedFiles: 0,
    });
    expect(snapshot.results[0]?.reason).toContain("占用已恢复至上限以内");
    expect(snapshot.batch).toBeNull();
  });

  it("直播间上限：倒计时期间手动删除其他录像后不再移走预告录像", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const a = await f.makeRecording(
      "r1-room-a.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const b = await f.makeRecording(
      "r1-room-b.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await confirmRoomLimit(f.services.storageCleanup, f.roomId, 3 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([a.id]);

    await rm(b.file);
    await f.tickUntilDone(batch.id);

    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(a.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.rooms[0]?.occupiedBytes).toBe(2 * MB);
    expect(snapshot.results[0]).toMatchObject({
      recordingId: a.id,
      status: "not_moved",
    });
    expect(snapshot.results[0]?.reason).toContain("占用已恢复至上限以内");
    expect(snapshot.batch).toBeNull();
  });
});

describe("R2 自动清理复用待处理文件安全检查", () => {
  it("原始录像仍有 .buffer 暂存时不进入自动清理，清理暂存后可正常预告", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording(
      "r2-primary-buffer.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    const spool = await addPendingSpool(f, rec.file);

    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();

    await rm(spool, { recursive: true, force: true });
    await f.services.storageCleanup.manualCheck();
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([rec.id]);
    expect(batch?.items[0]?.files.map((file) => file.path)).toEqual([rec.file]);
  });

  it("后处理文件存在待处理暂存时整组不进入自动清理", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording(
      "r2-derived-buffer.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    const derived = await f.addDerivedFile(rec.id, "r2-derived-buffer.mp4", 1);
    const spool = await addPendingSpool(f, derived.file);

    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(derived.file)).toBeTruthy();

    await rm(spool, { recursive: true, force: true });
    await f.services.storageCleanup.manualCheck();
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([rec.id]);
    expect(batch?.items[0]?.files.map((file) => file.path)).toEqual(
      expect.arrayContaining([rec.file, derived.file]),
    );
  });

  it("YouTube 录像存在未处理的分段或发布文件时保留", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording(
      "r2-youtube.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    f.services.db
      .prepare("UPDATE recordings SET platform='youtube' WHERE id=?")
      .run(rec.id);
    const sidecar = rec.file + ".youtube-publish.json";
    await writeFile(sidecar, "{}");

    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();

    await rm(sidecar);
    await f.services.storageCleanup.manualCheck();
    expect(
      f.services.storageCleanup.batchView()?.items.map((item) => item.recordingId),
    ).toEqual([rec.id]);
  });
});

describe("R3 预告后文件替换并重新登记清单时跳过并重新预告", () => {
  it("同一路径的新文件不会被移动，旧预告失效并生成带新指纹的预告", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording(
      "r3-replaced.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([rec.id]);
    const originalFingerprint = previewFingerprint(f, batch.id, rec.id);
    expect(originalFingerprint).toBeTruthy();

    await rm(rec.file);
    const replacement = Buffer.alloc(3 * MB, 7);
    await writeFile(rec.file, replacement);
    await f.services.recordingFiles.trackVideoFile(rec.id, rec.file, "primary");
    const updated = f.services.recordingFiles.manifestEntries(rec.id)[0]!;
    expect(updated.fingerprint).not.toBe(originalFingerprint);
    expect(updated.size_bytes).toBe(3 * MB);

    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(0);
    expect(f.trash.moved).toHaveLength(0);
    expect((await readFile(rec.file)).equals(replacement)).toBe(true);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.results[0]).toMatchObject({
      recordingId: rec.id,
      status: "not_moved",
    });
    expect(snapshot.results[0]?.reason).toContain("与预告时不一致");

    await waitFor(() => f.services.storageCleanup.batchView() !== null);
    const next = f.services.storageCleanup.batchView()!;
    expect(next.id).not.toBe(batch.id);
    expect(next.items.map((item) => item.recordingId)).toEqual([rec.id]);
    expect(previewFingerprint(f, next.id, rec.id)).toBe(updated.fingerprint);
    expect(next.totalBytes).toBe(3 * MB);
  });
});

describe("R5 移动结果不确定或异常中断的录像隔离待核对", () => {
  it("原生返回 unconfirmed 后记录待核对且不再进入下一轮预告", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording(
      "r5-unconfirmed.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    f.trash.failures.set(rec.file, {
      status: "unconfirmed",
      reason: "无法确认是否进入回收站",
    });

    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(1);
    expect(await readFile(rec.file)).toBeTruthy();
    const ops = f.services.db
      .prepare("SELECT status, error FROM storage_trash_ops WHERE recording_id=?")
      .all(rec.id) as Array<{ status: string; error: string | null }>;
    expect(ops).toHaveLength(1);
    expect(ops[0]?.status).toBe("unconfirmed");
    expect(ops[0]?.error).toContain("无法确认是否进入回收站");

    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.results[0]).toMatchObject({
      recordingId: rec.id,
      status: "not_moved",
    });
    expect(snapshot.results[0]?.reason).toContain("无法确认是否进入回收站");
    expect(snapshot.occupancy.heldBytes).toBe(2 * MB);
    expect(snapshot.batch).toBeNull();

    await f.services.storageCleanup.manualCheck();
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(1);
  });

  it("pending、interrupted 与旧版崩溃 failed 记录均排除出自动清理，无关失败仍可预告", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording(
      "r5-quarantine.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    const now = f.clock.iso();
    f.services.db
      .prepare(
        "INSERT INTO storage_trash_ops(id,batch_id,recording_id,path,fingerprint,size_bytes,status,error,created_at,updated_at) VALUES ('op-quarantine',NULL,?,?,'file:1:1:1:1',?,'failed','服务重启中断，文件仍保留在原位置',?,?)",
      )
      .run(rec.id, rec.file, rec.size, now, now);

    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    expect(
      (await f.services.storageCleanup.snapshot()).occupancy.heldBytes,
    ).toBe(2 * MB);

    for (const [status, error] of [
      ["pending", null],
      ["interrupted", "服务重启中断，文件仍保留在原位置"],
      ["failed", "服务重启中断，移动结果待调查"],
    ] as const) {
      f.services.db
        .prepare(
          "UPDATE storage_trash_ops SET status=?, error=? WHERE id='op-quarantine'",
        )
        .run(status, error);
      await f.services.storageCleanup.manualCheck();
      expect(f.services.storageCleanup.batchView()).toBeNull();
    }

    f.services.db
      .prepare(
        "UPDATE storage_trash_ops SET status='failed', error='临时读写错误' WHERE id='op-quarantine'",
      )
      .run();
    await f.services.storageCleanup.manualCheck();
    expect(
      f.services.storageCleanup.batchView()?.items.map((item) => item.recordingId),
    ).toEqual([rec.id]);
  });
});

describe("R6 旧版本历史录像占用统计与可信清单补全", () => {
  it("存在可信历史指纹绑定的录像补全清单并计入占用、可正常预告", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "r6-trusted.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    const manifest = f.services.recordingFiles.manifestEntries(rec.id)[0]!;
    const binding = f.services.db
      .prepare("SELECT root, volume_id, fingerprint FROM recording_volumes WHERE recording_id=?")
      .get(rec.id) as { root: string; volume_id: string; fingerprint: string } | undefined;
    expect(binding?.fingerprint).toBeTruthy();
    f.services.db
      .prepare("DELETE FROM recording_video_files WHERE recording_id=?")
      .run(rec.id);
    expect(f.services.recordingFiles.manifestEntries(rec.id)).toEqual([]);

    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy).toMatchObject({
      heldBytes: 2 * MB,
      files: 1,
      unmanagedBytes: 0,
      unmanagedFiles: 0,
    });
    const restored = f.services.recordingFiles.manifestEntries(rec.id);
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({
      path: rec.file,
      state: "present",
      fingerprint: manifest.fingerprint,
      size_bytes: rec.size,
    });

    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    expect(
      f.services.storageCleanup.batchView()?.items.map((item) => item.recordingId),
    ).toEqual([rec.id]);
    const batch = f.services.storageCleanup.batchView()!;
    expect(previewFingerprint(f, batch.id, rec.id)).toBe(manifest.fingerprint);
  });

  it("没有可信指纹的历史录像单独统计并计入占用，但禁止自动清理", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "r6-untrusted.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    f.services.db
      .prepare("DELETE FROM recording_video_files WHERE recording_id=?")
      .run(rec.id);
    f.services.db
      .prepare("UPDATE recording_volumes SET fingerprint=NULL WHERE recording_id=?")
      .run(rec.id);

    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy).toMatchObject({
      heldBytes: 2 * MB,
      files: 1,
      unmanagedBytes: 2 * MB,
      unmanagedFiles: 1,
    });
    expect(snapshot.global.occupiedBytes).toBe(2 * MB);
    expect(snapshot.rooms[0]?.occupiedBytes).toBe(2 * MB);
    expect(f.services.recordingFiles.manifestEntries(rec.id)).toEqual([]);

    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    await f.services.storageCleanup.manualCheck();
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toBeTruthy();
    expect(
      (await f.services.storageCleanup.snapshot()).occupancy.unmanagedBytes,
    ).toBe(2 * MB);
  });
});

describe("R7 手动删除的文件释放占用且不触发多余清理", () => {
  it("在系统中删除录像后占用下降，不再把其他正常录像移入回收站", async () => {
    const f = await fixture();
    await f.services.storageCleanup.updateGlobalLimit(3 * MB, false);
    const deleted = await f.makeRecording(
      "r7-deleted.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const kept = await f.makeRecording(
      "r7-kept.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await rm(deleted.file);

    const snapshot = await f.services.storageCleanup.setEnabled(true);
    expect(snapshot.occupancy).toMatchObject({
      heldBytes: 2 * MB,
      files: 1,
      completedBytes: 2 * MB,
      unavailableBytes: 0,
    });
    expect(snapshot.global).toMatchObject({
      occupiedBytes: 2 * MB,
      overBytes: 0,
    });
    expect(snapshot.batch).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(kept.file)).toBeTruthy();

    await f.services.storageCleanup.manualCheck();
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(kept.file)).toBeTruthy();
  });
});
