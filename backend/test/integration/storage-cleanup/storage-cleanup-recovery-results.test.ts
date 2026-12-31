import { confirmGlobalLimit, confirmRoomLimit } from "./storage-cleanup-confirm.js";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../../src/api/server.js";
import { buildServices } from "../../../src/core/services.js";
import { openDatabase, type DB } from "../../../src/db/connection.js";
import { MIGRATIONS, runMigrations } from "../../../src/db/migrations/index.js";
import {
  HOST,
  MB,
  FakeTrash,
  createStorageFixture,
  waitFor,
  type StorageFixture,
} from "./storage-cleanup-suite.js";

const fixtures: StorageFixture[] = [];

async function fixture(options: { fileBacked?: boolean } = {}) {
  const created = await createStorageFixture(options);
  fixtures.push(created);
  return created;
}

async function apiFixture() {
  return fixture();
}

afterEach(async () => {
  for (const item of fixtures.splice(0).reverse()) await item.close();
});

function migrateTo(db: DB, version: number): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
  for (const migration of MIGRATIONS.filter((item) => item.version <= version)) {
    const foreignKeys = db.pragma("foreign_keys", { simple: true });
    if (migration.foreignKeysOff) db.pragma("foreign_keys = OFF");
    try {
      db.transaction(() => {
        if (migration.up) migration.up(db);
        else if (migration.sql) db.exec(migration.sql);
        db.prepare("INSERT OR IGNORE INTO schema_version (version) VALUES (?)").run(migration.version);
      })();
    } finally {
      if (migration.foreignKeysOff) db.pragma(`foreign_keys = ${foreignKeys ? "ON" : "OFF"}`);
    }
  }
}

function seedLegacyStorage(db: DB): void {
  const now = "2026-08-27T00:00:00.000Z";
  db.prepare("INSERT INTO rooms (id, platform, url, display_name, created_at, updated_at) VALUES ('room-legacy','bilibili','https://live.bilibili.com/1234','旧房间',?,?)").run(now, now);
  db.prepare("INSERT INTO recordings (id, room_id, platform, stream_title, state, started_at, ended_at, created_at) VALUES ('rec-legacy','room-legacy','bilibili','旧录像','completed',?,?,?)").run(now, now, now);
  db.prepare("INSERT INTO storage_limits (scope, limit_bytes, updated_at) VALUES ('global', ?, ?)").run(2 * MB, now);
  db.prepare("INSERT INTO storage_cleanup_state (id, paused, updated_at) VALUES (1, 1, ?)").run(now);
  db.prepare("INSERT INTO storage_protected (recording_id, created_at) VALUES ('rec-legacy', ?)").run(now);
  db.prepare("INSERT INTO storage_trash_batches (id, created_at, remaining_ms, last_seen_at, status, reason, updated_at) VALUES ('batch-legacy', ?, 60000, NULL, 'pending', NULL, ?)").run(now, now);
  db.prepare(
    "INSERT INTO storage_cleanup_results (id, batch_id, recording_id, room_id, status, moved_files, total_files, moved_bytes, reason, created_at) VALUES ('result-legacy', NULL, 'rec-legacy', NULL, 'trashed', 1, 1, ?, NULL, ?)",
  ).run(MB, now);
}

describe("E. 恢复、迁移与数据完整性", () => {
  it.each([67, 68, 70])("E1 从 v%s 升级到 v71：新增 enabled/策略版本/确认快照，既有数据保留且迁移幂等", (version) => {
    const db = openDatabase(":memory:");
    try {
      migrateTo(db, version);
      seedLegacyStorage(db);
      if (version >= 68) {
        db.prepare("UPDATE storage_cleanup_results SET recording_title='旧标题', room_name='旧房间', file_names=? WHERE id='result-legacy'").run('["legacy.flv"]');
      }
      expect(runMigrations(db)).toBe(71 - version);
      const columns = db.prepare("SELECT name FROM pragma_table_info('storage_cleanup_state')").all() as Array<{ name: string }>;
      expect(columns.map((item) => item.name)).toEqual(expect.arrayContaining(["paused", "enabled", "updated_at", "policy_version"]));
      const batchColumns = db.prepare("SELECT name FROM pragma_table_info('storage_trash_batches')").all() as Array<{ name: string }>;
      expect(batchColumns.map((item) => item.name)).toContain("policy_version");
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='storage_confirmations'").get()).toEqual({ name: "storage_confirmations" });
      const state = db.prepare("SELECT paused, enabled, policy_version FROM storage_cleanup_state WHERE id=1").get();
      expect(state).toEqual({ paused: 1, enabled: 0, policy_version: 0 });
      // 历史批次没有绑定策略版本，必须保持可执行（兼容历史版本）。
      expect(db.prepare("SELECT policy_version FROM storage_trash_batches WHERE id='batch-legacy'").get()).toEqual({ policy_version: null });
      expect(db.prepare("SELECT limit_bytes FROM storage_limits WHERE scope='global'").get()).toEqual({ limit_bytes: 2 * MB });
      expect(db.prepare("SELECT recording_id FROM storage_protected").all()).toEqual([{ recording_id: "rec-legacy" }]);
      expect(db.prepare("SELECT status FROM storage_trash_batches WHERE id='batch-legacy'").get()).toEqual({ status: "pending" });
      const result = db.prepare("SELECT status, moved_files, recording_title, room_name, file_names FROM storage_cleanup_results WHERE id='result-legacy'").get() as Record<string, unknown>;
      expect(result.status).toBe("trashed");
      expect(result.moved_files).toBe(1);
      if (version === 67) {
        expect(result.recording_title).toBeNull();
        expect(result.room_name).toBeNull();
        expect(result.file_names).toBeNull();
      } else {
        expect(result.recording_title).toBe("旧标题");
        expect(result.room_name).toBe("旧房间");
        expect(result.file_names).toBe('["legacy.flv"]');
      }
      expect(runMigrations(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  it("E2 历史清理结果缺少 v68 新列时快照回退查询录像标题与直播间名", async () => {
    const f = await fixture();
    const rec = await f.makeRecording("legacy-result.flv", 1, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z", { title: "历史直播标题" });
    f.services.db.prepare(
      `INSERT INTO storage_cleanup_results
       (id,batch_id,recording_id,room_id,status,moved_files,total_files,moved_bytes,reason,created_at)
       VALUES ('legacy-with-rec',NULL,?,NULL,'trashed',1,1,?,NULL,'2026-08-27T00:00:00.000Z')`,
    ).run(rec.id, rec.size);
    f.services.db.prepare(
      `INSERT INTO storage_cleanup_results
       (id,batch_id,recording_id,room_id,status,moved_files,total_files,moved_bytes,reason,created_at)
       VALUES ('legacy-room-only',NULL,NULL,?,'partial',1,2,?,NULL,'2026-08-28T00:00:00.000Z')`,
    ).run(f.roomId, 1234);
    const snapshot = await f.services.storageCleanup.snapshot();
    const withRec = snapshot.results.find((item) => item.id === "legacy-with-rec");
    expect(withRec).toMatchObject({
      recordingTitle: "历史直播标题",
      roomName: f.roomName,
      fileNames: [],
      status: "trashed",
      movedFiles: 1,
      totalFiles: 1,
    });
    const roomOnly = snapshot.results.find((item) => item.id === "legacy-room-only");
    expect(roomOnly).toMatchObject({ recordingTitle: null, roomName: f.roomName, fileNames: [], status: "partial" });
  });

  async function restart(f: StorageFixture) {
    await f.app.close();
    const trash = new FakeTrash(f.temporary);
    const services = buildServices({ dbPath: f.dbPath, clock: f.clock });
    services.storageCleanup.setNative(trash);
    const { app } = buildApp(services);
    return { services, app, trash };
  }

  it("E3 重启时 pending 批次取消并说明原因，开启状态下重新评估生成新批次", async () => {
    const f = await fixture({ fileBacked: true });
    const rec = await f.makeRecording("restart-pending.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const oldBatch = f.services.storageCleanup.batchView()!;
    const restarted = await restart(f);
    try {
      await waitFor(() => {
        const row = restarted.services.db.prepare("SELECT status, reason FROM storage_trash_batches WHERE id=?").get(oldBatch.id) as { status: string; reason: string } | undefined;
        return row?.status === "cancelled" && Boolean(restarted.services.storageCleanup.batchView());
      });
      const oldRow = restarted.services.db.prepare("SELECT status, reason FROM storage_trash_batches WHERE id=?").get(oldBatch.id) as { status: string; reason: string };
      expect(oldRow.status).toBe("cancelled");
      expect(oldRow.reason).toContain("服务重启");
      const snapshot = await restarted.services.storageCleanup.snapshot();
      expect(snapshot.enabled).toBe(true);
      expect(snapshot.batch?.id).not.toBe(oldBatch.id);
      expect(snapshot.batch?.status).toBe("pending");
      expect(snapshot.batch?.remainingMs).toBe(60_000);
      expect(snapshot.batch?.items.map((item) => item.recordingId)).toEqual([rec.id]);
      expect(restarted.trash.moved).toHaveLength(0);
      expect(await readFile(rec.file)).toBeTruthy();
    } finally {
      await restarted.app.close();
    }
  });

  it("E3 关闭状态下重启不续跑旧倒计时，也不生成新批次", async () => {
    const f = await fixture({ fileBacked: true });
    const rec = await f.makeRecording("restart-disabled-pending.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const oldBatch = f.services.storageCleanup.batchView()!;
    f.services.db.prepare("UPDATE storage_cleanup_state SET enabled=0 WHERE id=1").run();
    const restarted = await restart(f);
    try {
      await waitFor(() => {
        const row = restarted.services.db.prepare("SELECT status FROM storage_trash_batches WHERE id=?").get(oldBatch.id) as { status: string } | undefined;
        return row?.status === "cancelled";
      });
      const snapshot = await restarted.services.storageCleanup.snapshot();
      expect(snapshot.enabled).toBe(false);
      expect(snapshot.batch).toBeNull();
      expect(restarted.trash.moved).toHaveLength(0);
      expect(await readFile(rec.file)).toBeTruthy();
    } finally {
      await restarted.app.close();
    }
  });

  it("E4 重启恢复 executing 批次：已存在文件标记 interrupted 待核对、消失文件标记 unconfirmed、批次 completed 且不自动重试", async () => {
    const f = await fixture({ fileBacked: true });
    const rec = await f.makeRecording("interrupted.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    const manifest = f.services.recordingFiles.manifestEntries(rec.id)[0]!;
    const now = "2026-08-28T00:00:00.000Z";
    const missingPath = path.join(f.directory, "missing-after-crash.flv");
    f.services.db.prepare(
      "INSERT INTO storage_trash_batches(id,created_at,remaining_ms,last_seen_at,status,reason,updated_at) VALUES ('exec-batch',?,1000,NULL,'executing',NULL,?)",
    ).run(now, now);
    f.services.db.prepare(
      `INSERT INTO storage_trash_batch_items
       (batch_id,recording_id,position,room_id,room_name,title,started_at,primary_path,primary_created_at,hit_scope,size_bytes,files)
       VALUES ('exec-batch',?,0,?,?,'interrupted.flv',?,?,NULL,'global',?,?)`,
    ).run(rec.id, f.roomId, f.roomName, "2026-08-27T00:00:00.000Z", rec.file, rec.size, JSON.stringify([{ path: rec.file, role: "primary", sizeBytes: rec.size, fingerprint: manifest.fingerprint, createdAt: null, volumeRoot: "", volumeId: null }]));
    const insertOp = f.services.db.prepare(
      "INSERT INTO storage_trash_ops(id,batch_id,recording_id,path,fingerprint,size_bytes,status,error,created_at,updated_at) VALUES (?, 'exec-batch', ?, ?, ?, ?, 'pending', NULL, ?, ?)",
    );
    insertOp.run("op-exists", rec.id, rec.file, manifest.fingerprint, rec.size, now, now);
    insertOp.run("op-missing", rec.id, missingPath, "file:1:1:1:1", 111, now, now);

    const restarted = await restart(f);
    try {
      await waitFor(() => {
        const row = restarted.services.db.prepare("SELECT status FROM storage_trash_batches WHERE id='exec-batch'").get() as { status: string };
        return row.status === "completed";
      });
      const batch = restarted.services.db.prepare("SELECT status, reason FROM storage_trash_batches WHERE id='exec-batch'").get() as { status: string; reason: string };
      expect(batch.status).toBe("completed");
      expect(batch.reason).toContain("服务重启中断");
      const ops = restarted.services.db.prepare("SELECT id, status, error FROM storage_trash_ops ORDER BY id").all() as Array<{ id: string; status: string; error: string }>;
      expect(ops).toEqual([
        { id: "op-exists", status: "interrupted", error: expect.stringContaining("文件仍保留") },
        { id: "op-missing", status: "unconfirmed", error: expect.stringContaining("移动结果待调查") },
      ]);
      expect(await readFile(rec.file)).toBeTruthy();
      expect(restarted.services.recordingFiles.manifestEntries(rec.id)[0]?.state).toBe("present");
      const snapshot = await restarted.services.storageCleanup.snapshot();
      expect(snapshot.batch).toBeNull();
      expect(snapshot.occupancy.heldBytes).toBe(2 * MB);
      expect(restarted.trash.moved).toHaveLength(0);
      expect(restarted.trash.calls).toHaveLength(0);
      await restarted.services.storageCleanup.manualCheck();
      expect(restarted.trash.calls).toHaveLength(0);
    } finally {
      await restarted.app.close();
    }
  });

  it("E5 重启物化已标记 trashed 但未写 recording_trash 的部分结果，剩余文件不再作为新组提交", async () => {
    const f = await fixture({ fileBacked: true });
    const rec = await f.makeRecording("materialize.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    const derived = await f.addDerivedFile(rec.id, "materialize-derived.mp4", 1);
    await rm(rec.file);
    f.services.db.prepare("UPDATE recording_video_files SET state='trashed', moved_at=? WHERE recording_id=? AND path=?").run("2026-08-28T00:00:00.000Z", rec.id, rec.file);
    expect(f.services.db.prepare("SELECT 1 FROM recording_trash WHERE recording_id=?").get(rec.id)).toBeUndefined();

    const restarted = await restart(f);
    try {
      await waitFor(() => Boolean(restarted.services.db.prepare("SELECT 1 FROM recording_trash WHERE recording_id=?").get(rec.id)));
      const row = restarted.services.db.prepare("SELECT status, hit_scope, moved_files FROM recording_trash WHERE recording_id=?").get(rec.id) as { status: string; hit_scope: string; moved_files: string };
      expect(row.status).toBe("partial");
      expect(row.hit_scope).toBe("global");
      expect(JSON.parse(row.moved_files)).toEqual([rec.file]);
      const snapshot = await restarted.services.storageCleanup.snapshot();
      expect(snapshot.occupancy.heldBytes).toBe(1 * MB);
      expect(snapshot.occupancy.pendingTrashBytes).toBe(2 * MB);
      expect(snapshot.batch).toBeNull();
      expect(restarted.services.recordings.get(rec.id)?.trash).toMatchObject({ status: "partial", movedFiles: [rec.file] });
      expect(await readFile(derived.file)).toBeTruthy();
      expect(restarted.trash.calls).toHaveLength(0);
      expect(restarted.services.db.prepare("SELECT COUNT(*) AS c FROM storage_trash_ops").get()).toEqual({ c: 0 });
    } finally {
      await restarted.app.close();
    }
  });

  it("E6 重置数据会清空全部存储清理状态、操作记录与执行结果，总开关回到默认关闭", async () => {
    const f = await apiFixture();
    const rec = await f.makeRecording("reset-storage.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    f.services.db.prepare("INSERT INTO storage_protected(recording_id, created_at) VALUES (?, ?)").run(rec.id, "2026-08-27T02:00:00.000Z");
    f.services.db.prepare(
      "INSERT INTO storage_trash_ops(id,batch_id,recording_id,path,fingerprint,size_bytes,status,error,created_at,updated_at) VALUES ('reset-op',?,?,?, 'fp', ?, 'pending', NULL, '2026-08-27T02:00:00.000Z', '2026-08-27T02:00:00.000Z')",
    ).run(batch.id, rec.id, rec.file, rec.size);
    f.services.db.prepare(
      `INSERT INTO storage_cleanup_results
       (id,batch_id,recording_id,room_id,status,moved_files,total_files,moved_bytes,reason,recording_title,room_name,file_names,created_at)
       VALUES ('reset-result',NULL,?,?,'trashed',1,1,?,NULL,'重置前','测试直播间','["reset.flv"]','2026-08-27T03:00:00.000Z')`,
    ).run(rec.id, f.roomId, rec.size);
    (f.services.storageCleanup as unknown as { lastReason: string | null }).lastReason = "重置前旧原因";

    const response = await f.app.inject({
      method: "POST",
      url: "/api/v1/settings/reset",
      headers: HOST,
      payload: { confirm: "RESET", keepRecordings: true },
    });
    expect(response.statusCode).toBe(200);
    for (const table of [
      "storage_limits",
      "storage_cleanup_state",
      "storage_protected",
      "storage_trash_batches",
      "storage_trash_batch_items",
      "storage_trash_ops",
      "storage_cleanup_results",
      "recording_video_files",
      "recording_trash",
    ]) {
      expect(f.services.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()).toEqual({ c: 0 });
    }
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot).toMatchObject({
      enabled: false,
      paused: false,
      pausedReason: null,
      batch: null,
      protected: [],
      results: [],
      blocked: [],
      lastReason: null,
    });
    expect(snapshot.global.limitBytes).toBe(0);
    expect(snapshot.rooms).toEqual([]);
    expect(await readFile(rec.file)).toBeTruthy();
    await f.services.storageCleanup.manualCheck();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
  });
});
