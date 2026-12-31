import { appendFile, chmod, readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../../src/api/server.js";
import { buildServices } from "../../../src/core/services.js";
import { StorageCleanupRepo } from "../../../src/storage/cleanup/storage-cleanup.repo.js";
import type {
  NativeTrash,
  TrashMoveRequest,
  TrashMoveResult,
} from "../../../src/storage/native-trash.js";
import {
  FakeTrash,
  HOST,
  MB,
  createStorageFixture,
  insertClipJob,
  waitFor,
  type StorageFixture,
} from "./storage-cleanup-suite.js";

const fixtures: StorageFixture[] = [];

async function fixture(options: { fileBacked?: boolean } = {}) {
  const created = await createStorageFixture(options);
  fixtures.push(created);
  return created;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const item of fixtures.splice(0).reverse()) await item.close();
}, 60_000);

/** Preview first, then confirm with the token the preview handed out. */
async function confirmGlobal(f: StorageFixture, value: number) {
  const preview = await f.services.storageCleanup.updateGlobalLimit(value, false);
  if (preview.status !== "confirmation_required") return preview;
  return f.services.storageCleanup.updateGlobalLimit(value, true, preview.confirmationId);
}

async function confirmRoom(f: StorageFixture, roomId: string, value: number) {
  const preview = await f.services.storageCleanup.updateRoomLimit(roomId, value, false);
  if (preview.status !== "confirmation_required") return preview;
  return f.services.storageCleanup.updateRoomLimit(roomId, value, true, preview.confirmationId);
}

/** One recording that owns two files in the same directory. */
async function group(f: StorageFixture, name = "group") {
  const rec = await f.makeRecording(
    `${name}-original.flv`,
    2,
    "2026-08-25T00:00:00.000Z",
    "2026-08-25T01:00:00.000Z",
  );
  const copy = await f.addDerivedFile(rec.id, `${name}-copy.mp4`, 2);
  return { rec, copy };
}

function manifestFiles(f: StorageFixture, recordingId: string) {
  return f.services.recordingFiles.manifestEntries(recordingId);
}

describe("S1 同组文件变化后不得多清理", () => {
  it("同组文件在最终校验前被外部移走：整组保留，剩余文件不得移动", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const { rec, copy } = await group(f);
    const saved = await confirmGlobal(f, 2 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([rec.id]);

    // 外部在配额判定之后、最终校验之前把 copy.mp4 拿走：占用已满足上限。
    const original = f.services.recordingFiles.exclusive.bind(f.services.recordingFiles);
    let removed = false;
    (f.services.recordingFiles as unknown as {
      exclusive: (row: unknown, wall: boolean, job: () => Promise<unknown>) => Promise<unknown>;
    }).exclusive = async (row, wall, job) => {
      if (!removed) {
        removed = true;
        await rm(copy.file);
      }
      return original(row as never, wall, job);
    };

    await f.tickUntilDone(batch.id);

    expect(f.trash.calls).toHaveLength(0);
    expect(f.trash.moved).toHaveLength(0);
    expect(await readFile(rec.file)).toHaveLength(2 * MB);
    expect(
      f.services.db.prepare("SELECT COUNT(*) AS c FROM recording_trash").get(),
    ).toEqual({ c: 0 });
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.results.map((item) => item.status)).toEqual(["not_moved"]);
    expect(snapshot.occupancy.heldBytes).toBe(2 * MB);
  });

  it("同组任一文件身份变化：整组保留，不得部分移动", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const { rec, copy } = await group(f, "identity");
    const saved = await confirmGlobal(f, 2 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;

    // 同名同大小替换：指纹变化。
    await writeFile(copy.file, Buffer.alloc(2 * MB, 9));

    await f.tickUntilDone(batch.id);

    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toHaveLength(2 * MB);
    expect(await readFile(copy.file)).toHaveLength(2 * MB);
    for (const row of manifestFiles(f, rec.id))
      expect(row.state).toBe("present");
  });

  it("访问异常不得误判为缺失，且不得移动同组任何文件", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const { rec, copy } = await group(f, "access");
    const saved = await confirmGlobal(f, 2 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;

    await chmod(f.directory, 0o000);
    try {
      await f.tickUntilDone(batch.id);
      expect(f.trash.calls).toHaveLength(0);
    } finally {
      await chmod(f.directory, 0o755);
    }

    expect(await readFile(rec.file)).toHaveLength(2 * MB);
    expect(await readFile(copy.file)).toHaveLength(2 * MB);
    for (const row of manifestFiles(f, rec.id))
      expect(row.state).toBe("present");
  });

  it("原生回收站返回未执行文件：不得记为成功或缺失，剩余文件保留并持久化暂停", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const { rec, copy } = await group(f, "partial");
    const saved = await confirmGlobal(f, 2 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;

    const original = f.trash.move.bind(f.trash);
    f.trash.move = async (files: TrashMoveRequest[]) => {
      const results: TrashMoveResult[] = [];
      for (const file of files) {
        if (file.path === rec.file) {
          const moved = await original([file]);
          results.push(moved[0]!);
          continue;
        }
        results.push({
          path: file.path,
          status: "not_attempted" as never,
          reason: "前一个文件结果异常，已停止后续移动",
        });
      }
      return results;
    };

    await f.tickUntilDone(batch.id);

    expect(await readFile(copy.file)).toHaveLength(2 * MB);
    const copyRow = manifestFiles(f, rec.id).find((row) => row.path === copy.file)!;
    expect(copyRow.state).toBe("present");
    const ops = f.services.db
      .prepare("SELECT path, status FROM storage_trash_ops ORDER BY path")
      .all() as Array<{ path: string; status: string }>;
    const copyOp = ops.find((op) => op.path === copy.file)!;
    expect(copyOp.status).toBe("not_attempted");
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.paused).toBe(true);
    expect(snapshot.pendingReview.map((item) => item.recordingId)).toContain(rec.id);
    // 未确认结果不得自动重试。
    await f.services.storageCleanup.manualCheck();
    expect(f.trash.calls).toHaveLength(1);
  });

  it("原生回收站首个文件明确失败：后续文件不得移动，批次停止并暂停", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const { rec, copy } = await group(f, "firstfail");
    const saved = await confirmGlobal(f, 2 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;

    let moveCalls = 0;
    f.trash.move = async (files: TrashMoveRequest[]) => {
      moveCalls += 1;
      return files.map((file) =>
        file.path === rec.file
          ? { path: file.path, status: "failed" as const, reason: "模拟失败" }
          : {
              path: file.path,
              status: "not_attempted" as never,
              reason: "前一个文件失败，已停止后续移动",
            },
      );
    };

    await f.tickUntilDone(batch.id);

    expect(moveCalls).toBe(1);
    expect(f.trash.moved).toHaveLength(0);
    expect(await readFile(rec.file)).toHaveLength(2 * MB);
    expect(await readFile(copy.file)).toHaveLength(2 * MB);
    const ops = f.services.db
      .prepare("SELECT path, status FROM storage_trash_ops ORDER BY path")
      .all() as Array<{ path: string; status: string }>;
    expect(ops.find((op) => op.path === copy.file)?.status).toBe("not_attempted");
    for (const row of manifestFiles(f, rec.id)) expect(row.state).toBe("present");
  });

  it("移动完成后结果写入失败：暂停自动清理、保留待核对且不自动重试", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const { rec, copy } = await group(f, "afterfail");
    const saved = await confirmGlobal(f, 2 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;

    const originalMove = f.trash.move.bind(f.trash);
    let moved = false;
    f.trash.move = async (files: TrashMoveRequest[]) => {
      const results = await originalMove(files);
      moved = true;
      return results;
    };
    const realTransaction = StorageCleanupRepo.prototype.transaction;
    vi.spyOn(StorageCleanupRepo.prototype, "transaction").mockImplementation(function (
      this: StorageCleanupRepo,
      work: () => void,
    ) {
      if (moved) throw new Error("database is locked");
      return realTransaction.call(this, work);
    });

    await f.tickUntilDone(batch.id);

    // 文件确实已被移走，但结果无法写入：只能暂停并等待人工核对。
    expect(f.trash.moved).toHaveLength(2);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.paused).toBe(true);
    expect(snapshot.pendingReview.map((item) => item.recordingId)).toContain(rec.id);
    const ops = f.services.db
      .prepare("SELECT status FROM storage_trash_ops")
      .all() as Array<{ status: string }>;
    for (const op of ops) expect(op.status).toBe("pending");
    // 未确认结果不得自动重试。
    await f.services.storageCleanup.manualCheck();
    expect(f.trash.calls.map(files => files.map(file => file.path))).toEqual([[rec.file], [copy.file]]);
  });

  it("操作日志写入失败时不得发起任何移动", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const { rec, copy } = await group(f, "dbfail");
    const saved = await confirmGlobal(f, 2 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;

    vi.spyOn(StorageCleanupRepo.prototype, "insertTrashOp").mockImplementation(() => {
      throw new Error("database is locked");
    });

    await f.tickUntilDone(batch.id);

    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toHaveLength(2 * MB);
    expect(await readFile(copy.file)).toHaveLength(2 * MB);
  });
});

describe("S2 历史批次必须失效", () => {
  function insertLegacyBatch(
    f: StorageFixture,
    recordingId: string,
    files: string,
    policyVersion: number | null,
    id = "legacy-batch",
  ) {
    const now = "2026-08-28T00:00:00.000Z";
    f.services.db
      .prepare(
        "INSERT INTO storage_trash_batches(id,created_at,remaining_ms,last_seen_at,status,reason,updated_at,policy_version) VALUES (?,?,0,NULL,'pending',NULL,?,?)",
      )
      .run(id, now, now, policyVersion);
    const rec = f.services.recordings.get(recordingId)!;
    f.services.db
      .prepare(
        `INSERT INTO storage_trash_batch_items
         (batch_id,recording_id,position,room_id,room_name,title,started_at,primary_path,primary_created_at,hit_scope,size_bytes,files)
         VALUES (?,?,0,?,?,'legacy',?,?,NULL,'global',?,?)`,
      )
      .run(
        id,
        recordingId,
        rec.roomId,
        rec.roomName,
        rec.startedAt,
        rec.filePath,
        rec.fileSizeBytes,
        files,
      );
    return id;
  }

  it("缺少策略版本的历史批次：倒计时与立即执行都不得移动文件", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("legacy.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const manifest = manifestFiles(f, rec.id)[0]!;
    const files = JSON.stringify([
      {
        path: rec.file,
        role: "primary",
        sizeBytes: rec.size,
        fingerprint: manifest.fingerprint,
        createdAt: null,
        volumeRoot: "",
        volumeId: null,
      },
    ]);
    const tickId = insertLegacyBatch(f, rec.id, files, null, "legacy-tick");
    const execId = insertLegacyBatch(f, rec.id, files, null, "legacy-exec");

    const ticked = await f.services.storageCleanup.tick(tickId);
    expect(ticked).toBeNull();
    const executed = await f.services.storageCleanup.executeBatchNow(execId);
    expect(executed).toBeNull();

    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toHaveLength(2 * MB);
    for (const id of [tickId, execId]) {
      const row = f.services.db
        .prepare("SELECT status, reason FROM storage_trash_batches WHERE id=?")
        .get(id) as { status: string; reason: string };
      expect(row.status).toBe("cancelled");
    }
  });

  it("缺少可信文件快照的历史批次同样失效", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("legacy-files.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const files = JSON.stringify([{ path: rec.file, role: "primary", sizeBytes: rec.size }]);
    const policy = (
      f.services.db
        .prepare("SELECT policy_version FROM storage_cleanup_state WHERE id=1")
        .get() as { policy_version: number } | undefined
    )?.policy_version ?? null;
    const id = insertLegacyBatch(f, rec.id, files, policy);

    const executed = await f.services.storageCleanup.executeBatchNow(id);
    expect(executed).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toHaveLength(2 * MB);
  });

  it("升级后重新统计并重新生成计划与倒计时", async () => {
    const f = await fixture({ fileBacked: true });
    const rec = await f.makeRecording("legacy-boot.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    // 关闭状态下保存上限无需确认，随后开启自动清理。
    await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
    await f.services.storageCleanup.setEnabled(true);
    const manifest = manifestFiles(f, rec.id)[0]!;
    const files = JSON.stringify([
      {
        path: rec.file,
        role: "primary",
        sizeBytes: rec.size,
        fingerprint: manifest.fingerprint,
        createdAt: null,
        volumeRoot: "",
        volumeId: null,
      },
    ]);
    insertLegacyBatch(f, rec.id, files, null);

    await f.app.close();
    const trash = new FakeTrash(f.temporary);
    const services = buildServices({ dbPath: f.dbPath, clock: f.clock });
    services.storageCleanup.setNative(trash);
    const { app } = buildApp(services);
    try {
      await waitFor(() => {
        const row = services.db
          .prepare("SELECT status FROM storage_trash_batches WHERE id='legacy-batch'")
          .get() as { status: string } | undefined;
        return row?.status === "cancelled";
      });
      await waitFor(() => {
        const batch = services.storageCleanup.batchView();
        return Boolean(batch && batch.id !== "legacy-batch");
      });
      const batch = services.storageCleanup.batchView()!;
      expect(batch.id).not.toBe("legacy-batch");
      expect(batch.status).toBe("pending");
      const row = services.db
        .prepare("SELECT policy_version FROM storage_trash_batches WHERE id=?")
        .get(batch.id) as { policy_version: number | null };
      expect(row.policy_version).not.toBeNull();
      expect(trash.calls).toHaveLength(0);
      expect(await readFile(rec.file)).toHaveLength(2 * MB);
    } finally {
      await app.close();
    }
  });
});

describe("S3 服务层确认令牌", () => {
  it("confirm=true 缺少令牌：必须重新预览，不得保存上限或创建批次", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    await f.makeRecording("token.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");

    const result = await f.services.storageCleanup.updateGlobalLimit(1 * MB, true);
    expect(result.status).toBe("confirmation_required");
    expect(f.services.storageCleanup.globalLimit()).toBe(0);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
  });

  it("令牌过期：必须重新预览", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    await f.makeRecording("expire.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const preview = await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
    if (preview.status !== "confirmation_required") throw new Error("需要预览");

    f.clock.advance(30 * 60_000);
    const confirmed = await f.services.storageCleanup.updateGlobalLimit(1 * MB, true, preview.confirmationId);
    expect(confirmed.status).toBe("confirmation_required");
    expect(f.services.storageCleanup.globalLimit()).toBe(0);
    expect(f.trash.calls).toHaveLength(0);
  });

  it("令牌一次性：重复使用必须重新预览", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    await f.makeRecording("once.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const preview = await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
    if (preview.status !== "confirmation_required") throw new Error("需要预览");

    const first = await f.services.storageCleanup.updateGlobalLimit(1 * MB, true, preview.confirmationId);
    expect(first.status).toBe("saved");
    const second = await f.services.storageCleanup.updateGlobalLimit(1 * MB, true, preview.confirmationId);
    expect(second.status).toBe("confirmation_required");
  });

  it("并发确认同一令牌：只有一次生效", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    await f.makeRecording("race.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const preview = await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
    if (preview.status !== "confirmation_required") throw new Error("需要预览");

    const [a, b] = await Promise.all([
      f.services.storageCleanup.updateGlobalLimit(1 * MB, true, preview.confirmationId),
      f.services.storageCleanup.updateGlobalLimit(1 * MB, true, preview.confirmationId),
    ]);
    expect([a, b].filter((item) => item.status === "saved")).toHaveLength(1);
    expect(
      f.services.db.prepare("SELECT COUNT(*) AS c FROM storage_trash_batches").get(),
    ).toEqual({ c: 1 });
  });

  it("令牌范围或上限值不匹配：必须重新预览", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    await f.makeRecording("scope-a.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    await f.makeRecording("scope-b.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const preview = await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
    if (preview.status !== "confirmation_required") throw new Error("需要预览");

    // 3MB 仍低于 4MB 占用，必须重新预览而不是执行旧令牌。
    const wrongValue = await f.services.storageCleanup.updateGlobalLimit(3 * MB, true, preview.confirmationId);
    expect(wrongValue.status).toBe("confirmation_required");
    const wrongScope = await f.services.storageCleanup.updateRoomLimit(f.roomId, 1 * MB, true, preview.confirmationId);
    expect(wrongScope.status).toBe("confirmation_required");
    expect(f.services.storageCleanup.globalLimit()).toBe(0);
    expect(f.services.storageCleanup.roomLimit(f.roomId)).toBe(0);
    expect(f.trash.calls).toHaveLength(0);
  });

  it("无需确认的正常配置操作保持不变", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    await f.makeRecording("plain.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    // 上限高于占用：无需确认。
    const raised = await f.services.storageCleanup.updateGlobalLimit(100 * MB, false);
    expect(raised.status).toBe("saved");
    // 关闭状态下保存上限：无需确认。
    await f.services.storageCleanup.setEnabled(false);
    const saved = await f.services.storageCleanup.updateGlobalLimit(1 * MB, true);
    expect(saved.status).toBe("saved");
    expect(f.services.storageCleanup.globalLimit()).toBe(1 * MB);
    expect(f.trash.calls).toHaveLength(0);
  });
});

describe("S4 执行闸门与录制保护", () => {
  it("执行前新增剪辑任务：该录像不得移动", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("clip.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const saved = await confirmGlobal(f, 1 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;

    insertClipJob(f.services, rec.id, "running", "clip-running");

    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toHaveLength(2 * MB);
  });

  it("执行前暂停或关闭自动清理：不得移动", async () => {
    for (const action of ["pause", "disable"] as const) {
      const f = await fixture();
      await f.services.storageCleanup.setEnabled(true);
      const rec = await f.makeRecording(`gate-${action}.flv`, 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
      const saved = await confirmGlobal(f, 1 * MB);
      expect(saved.status).toBe("saved");
      const batch = f.services.storageCleanup.batchView()!;

      if (action === "pause") await f.services.storageCleanup.pause();
      else await f.services.storageCleanup.setEnabled(false);

      await f.tickUntilDone(batch.id);
      expect(f.trash.calls).toHaveLength(0);
      expect(await readFile(rec.file)).toHaveLength(2 * MB);
    }
  });

  it("执行前修改上限：批次失效不得移动", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("relimit.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const saved = await confirmGlobal(f, 1 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;

    await f.services.storageCleanup.updateGlobalLimit(0, false);

    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toHaveLength(2 * MB);
  });

  it("应用退出后旧任务不得发起新的文件移动", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("dispose.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const saved = await confirmGlobal(f, 1 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;

    f.services.storageCleanup.dispose();
    const executed = await f.services.storageCleanup.executeBatchNow(batch.id).catch(() => null);
    expect(executed).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toHaveLength(2 * MB);
  });

  it("清理期间存在录制中的录像：文件内容与状态保持不变", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const done = await f.makeRecording("done.flv", 2, "2026-08-24T00:00:00.000Z", "2026-08-24T01:00:00.000Z");
    const active = await f.makeRecording("active.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    f.services.db
      .prepare("UPDATE recordings SET state='recording', ended_at=NULL WHERE id=?")
      .run(active.id);

    const saved = await confirmGlobal(f, 1 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).not.toContain(active.id);

    // 录制在整个清理过程中持续写入，与清理真正并发。
    let writing = true;
    const writer = (async () => {
      const chunk = Buffer.alloc(64 * 1024, 7);
      while (writing) {
        await appendFile(active.file, chunk);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })();
    await f.tickUntilDone(batch.id);
    writing = false;
    await writer;

    // 录制中的录像无论清理如何收场都不得被触碰。
    expect(f.trash.moved.map((item) => item.path)).not.toContain(active.file);
    expect((await readFile(active.file)).length).toBeGreaterThan(2 * MB);
    expect(f.services.recordings.get(active.id)?.state).toBe("recording");
    for (const row of manifestFiles(f, active.id)) expect(row.state).toBe("present");
    void done;
  });
});

describe("S5 HTTP 入口与原生助手契约", () => {
  it("HTTP 确认缺少令牌时必须重新预览", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    await f.makeRecording("http.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const response = await f.app.inject({
      method: "PUT",
      url: "/api/v1/settings/storage/limits/global",
      headers: HOST,
      payload: { limitBytes: 1 * MB, confirm: true },
    });
    expect(response.json().status).toBe("confirmation_required");
    expect(f.services.storageCleanup.batchView()).toBeNull();
  });

  it("未执行的移动不得被记为成功或缺失", async () => {
    const stub: NativeTrash = {
      availability: async () => ({ available: true }),
      move: async (files: TrashMoveRequest[]) =>
        files.map((file) => ({
          path: file.path,
          status: "not_attempted" as never,
          reason: "预检未通过，未执行",
        })),
    };
    const f = await fixture();
    f.services.storageCleanup.setNative(stub);
    await f.services.storageCleanup.setEnabled(true);
    const { rec, copy } = await group(f, "stub");
    const saved = await confirmGlobal(f, 2 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;

    await f.tickUntilDone(batch.id);

    expect(await readFile(rec.file)).toHaveLength(2 * MB);
    expect(await readFile(copy.file)).toHaveLength(2 * MB);
    for (const row of manifestFiles(f, rec.id)) expect(row.state).toBe("present");
    const ops = f.services.db
      .prepare("SELECT status FROM storage_trash_ops")
      .all() as Array<{ status: string }>;
    for (const op of ops) expect(op.status).toBe("not_attempted");
    // 没有任何文件被移动，状态完全确定：批次停止但无需暂停或人工核对。
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.paused).toBe(false);
    expect(snapshot.pendingReview).toHaveLength(0);
  });

  it("移动前最后一刻配置被关闭：不得发起移动，且不得留下待核对记录", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const { rec, copy } = await group(f, "lastgate");
    const saved = await confirmGlobal(f, 2 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;

    // 操作日志写入之后、真正移动之前，策略被外部关闭。
    let disabled = false;
    const insert = StorageCleanupRepo.prototype.insertTrashOp;
    vi.spyOn(StorageCleanupRepo.prototype, "insertTrashOp").mockImplementation(function (
      this: StorageCleanupRepo,
      ...args: Parameters<StorageCleanupRepo["insertTrashOp"]>
    ) {
      if (!disabled) {
        disabled = true;
        f.services.db.prepare("UPDATE storage_cleanup_state SET enabled=0 WHERE id=1").run();
      }
      return insert.apply(this, args);
    });

    await f.tickUntilDone(batch.id);

    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toHaveLength(2 * MB);
    expect(await readFile(copy.file)).toHaveLength(2 * MB);
    const ops = f.services.db
      .prepare("SELECT status FROM storage_trash_ops")
      .all() as Array<{ status: string }>;
    for (const op of ops) expect(op.status).toBe("not_attempted");
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.pendingReview).toHaveLength(0);
  });

  it("移动前最后一刻新增任务：不得发起移动", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const { rec, copy } = await group(f, "lasttask");
    const saved = await confirmGlobal(f, 2 * MB);
    expect(saved.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView()!;

    // 身份校验通过之后、真正移动之前，一个新任务开始使用该录像。
    let started = false;
    const insert = StorageCleanupRepo.prototype.insertTrashOp;
    vi.spyOn(StorageCleanupRepo.prototype, "insertTrashOp").mockImplementation(function (
      this: StorageCleanupRepo,
      ...args: Parameters<StorageCleanupRepo["insertTrashOp"]>
    ) {
      if (!started) {
        started = true;
        insertClipJob(f.services, rec.id, "running", "clip-last-gate");
      }
      return insert.apply(this, args);
    });

    await f.tickUntilDone(batch.id);

    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toHaveLength(2 * MB);
    expect(await readFile(copy.file)).toHaveLength(2 * MB);
  });
});

it.each(["pause", "pause-resume"])("文件组内 %s 后不能继续移动，剩余文件进入待核对", async action => {
  const f = await fixture();
  const c = f.services.storageCleanup;
  const { rec, copy } = await group(f);
  const extra = await f.addDerivedFile(rec.id, "another.mp4", 1);
  const later = await f.makeRecording("other.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
  await c.setEnabled(true);
  await confirmGlobal(f, MB);
  const batch = c.batchView()!;
  expect(batch.items[0]?.recordingId).toBe(rec.id);
  const move = f.trash.move.bind(f.trash);
  vi.spyOn(f.trash, "move").mockImplementationOnce(async files => {
    const results = await move(files);
    await c.pause();
    if (action === "pause-resume") await c.resume();
    return results;
  });
  await c.executeBatchNow(batch.id);
  await waitFor(() => !c.busy);
  expect(f.trash.moved.map(file => file.path)).toEqual([rec.file]);
  for (const path of [copy.file, extra.file, later.file]) {
    expect((await readFile(path)).length).toBeGreaterThan(0);
  }
  const ops = f.services.db.prepare("SELECT path, status FROM storage_trash_ops").all();
  expect(ops).toHaveLength(3);
  expect(ops).toEqual(expect.arrayContaining([
    { path: rec.file, status: "moved" },
    { path: copy.file, status: "not_attempted" },
    { path: extra.file, status: "not_attempted" },
  ]));
  const snapshot = await c.snapshot();
  expect(snapshot.paused).toBe(true);
  expect(snapshot.pendingReview.map(item => item.recordingId)).toContain(rec.id);
  expect(f.services.recordings.get(rec.id)?.trash?.status).toBe("partial");
});

it.each(["before", "between"])("逐文件授权时检查正在写入的派生路径 %s", async phase => {
  const f = await fixture();
  const c = f.services.storageCleanup;
  const { rec, copy } = await group(f);
  await c.setEnabled(true);
  await confirmGlobal(f, MB);
  const batch = c.batchView()!;
  const owner = f.services.recordingFiles;
  const active = owner.isActive.bind(owner);
  let writing = phase === "before";
  vi.spyOn(owner, "isActive").mockImplementation((id, file) =>
    (writing && file === copy.file) || active(id, file));
  const move = f.trash.move.bind(f.trash);
  vi.spyOn(f.trash, "move").mockImplementationOnce(async files => {
    const result = await move(files);
    writing = true;
    return result;
  });
  await c.executeBatchNow(batch.id);
  await waitFor(() => !c.busy);
  expect(f.trash.moved.map(file => file.path)).toEqual(phase === "before" ? [] : [rec.file]);
  await appendFile(copy.file, "still recording");
  expect(await readFile(copy.file)).toHaveLength(2 * MB + "still recording".length);
});
