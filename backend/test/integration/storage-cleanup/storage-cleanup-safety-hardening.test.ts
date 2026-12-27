import { confirmGlobalLimit, confirmRoomLimit } from "./storage-cleanup-confirm.js";
import { chmod, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PackagedNativeTrash } from "../../../src/storage/native-trash.js";
import {
  HOST,
  MB,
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

afterEach(async () => {
  for (const item of fixtures.splice(0).reverse()) await item.close();
}, 60_000);

/** 用额外文件把录像所在目录撑到超过 64 个条目，复现大目录分支。 */
async function padDirectory(f: StorageFixture, count: number) {
  for (let i = 0; i < count; i += 1) {
    await writeFile(
      path.join(f.directory, "pad-" + String(i).padStart(3, "0") + ".bin"),
      "x",
    );
  }
  const entries = await readdir(f.directory);
  expect(entries.length).toBeGreaterThan(64);
}

describe("S1 大目录与小目录必须具有相同安全标准", () => {
  it.each([
    { name: "大目录（>64 个文件）", pad: 80 },
    { name: "小目录", pad: 0 },
  ])("移动 A 的同时外部移走 C：必须保留 B（$name）", async ({ pad }) => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    if (pad) await padDirectory(f, pad);
    const a = await f.makeRecording("A.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const b = await f.makeRecording("B.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const c = await f.makeRecording("C.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await confirmGlobalLimit(f.services.storageCleanup, 2 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([a.id, b.id]);

    const original = f.trash.move.bind(f.trash);
    let removed = false;
    f.trash.move = async (files) => {
      if (!removed) {
        removed = true;
        // 外部在移动 A 的同时把 C 拿走：占用已经降到上限以内。
        await rm(c.file);
      }
      return original(files);
    };

    await f.tickUntilDone(batch.id);

    expect(f.trash.moved.map((file) => file.path)).toEqual([a.file]);
    expect(await readFile(b.file)).toHaveLength(2 * MB);
    expect(f.trash.calls).toHaveLength(1);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(2 * MB);
    expect(snapshot.results.map((item) => item.status).sort()).toEqual(["not_moved", "trashed"]);
    const bResult = snapshot.results.find((item) => item.recordingId === b.id);
    expect(bResult?.status).toBe("not_moved");
  });

  it("外部变化发生在另一个目录时同样不得多清理", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const other = path.join(f.directory, "other");
    await mkdir(other, { recursive: true });
    const a = await f.makeRecording("A2.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const b = await f.makeRecording("B2.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    // C 位于另一个目录，通过清单登记为同一录像的派生文件。
    const cFile = path.join(other, "C2.flv");
    await writeFile(cFile, Buffer.alloc(2 * MB, 3));
    const c = await f.makeRecording("C2-owner.flv", 0.001, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z", { primary: false });
    await f.services.recordingFiles.trackVideoFile(c.id, cFile, "derived");
    await confirmGlobalLimit(f.services.storageCleanup, 2 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([a.id, b.id]);

    const original = f.trash.move.bind(f.trash);
    let removed = false;
    f.trash.move = async (files) => {
      if (!removed) {
        removed = true;
        await rm(cFile);
      }
      return original(files);
    };
    await f.tickUntilDone(batch.id);

    expect(f.trash.moved.map((file) => file.path)).toEqual([a.file]);
    expect(await readFile(b.file)).toHaveLength(2 * MB);
  });
});

describe("S2 确认名单必须绑定原始候选快照", () => {
  it("确认期间新增录像：不得静默扩大名单，必须重新预览", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const a = await f.makeRecording("confirm-A.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const b = await f.makeRecording("confirm-B.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    const preview = await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
    expect(preview.status).toBe("confirmation_required");
    if (preview.status !== "confirmation_required") return;
    expect(preview.candidates.map((item) => item.recordingId)).toEqual([a.id, b.id]);
    expect(typeof preview.confirmationId).toBe("string");

    // 用户看着弹窗期间新增了一条更早完成的录像。
    const sneaky = await f.makeRecording("confirm-sneaky.flv", 2, "2026-08-20T00:00:00.000Z", "2026-08-20T01:00:00.000Z");

    const confirmed = await f.services.storageCleanup.updateGlobalLimit(1 * MB, true, preview.confirmationId);
    expect(confirmed.status).toBe("confirmation_required");
    if (confirmed.status === "confirmation_required") {
      expect(confirmed.candidates.map((item) => item.recordingId)).toContain(sneaky.id);
    }
    expect(f.services.storageCleanup.globalLimit()).toBe(0);
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    for (const rec of [a, b, sneaky]) expect(await readFile(rec.file)).toBeTruthy();
  });

  it("确认时候选减少：允许按子集执行", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const a = await f.makeRecording("subset-A.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const b = await f.makeRecording("subset-B.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    const preview = await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
    if (preview.status !== "confirmation_required") throw new Error("需要预览");
    expect(preview.candidates.map((item) => item.recordingId)).toEqual([a.id, b.id]);
    // B 在确认前被外部移走，占用已经满足上限。
    await rm(b.file);
    const confirmed = await f.services.storageCleanup.updateGlobalLimit(1 * MB, true, preview.confirmationId);
    expect(confirmed.status).toBe("saved");
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId) ?? []).not.toContain(b.id);
    expect(await readFile(a.file)).toBeTruthy();
  });

  it("确认令牌与策略版本不匹配时必须重新预览", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    await f.makeRecording("policy-A.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const preview = await f.services.storageCleanup.updateGlobalLimit(1 * MB, false);
    if (preview.status !== "confirmation_required") throw new Error("需要预览");
    // 预览之后策略发生变化（旧令牌失效）。
    await f.services.storageCleanup.updateGlobalLimit(0, false);
    const confirmed = await f.services.storageCleanup.updateGlobalLimit(1 * MB, true, preview.confirmationId);
    expect(confirmed.status).toBe("confirmation_required");
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
  });

  it("HTTP 确认缺少快照令牌时必须重新预览，不得执行新计划", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const a = await f.makeRecording("http-A.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const b = await f.makeRecording("http-B.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    const url = "/api/v1/settings/storage/limits/global";
    const preview = await f.app.inject({ method: "PUT", url, headers: HOST, payload: { limitBytes: 2 * MB } });
    expect(preview.json().status).toBe("confirmation_required");

    // 没有令牌就无法证明用户看到的是哪份名单，必须回到预览而不是直接执行。
    const confirmed = await f.app.inject({ method: "PUT", url, headers: HOST, payload: { limitBytes: 2 * MB, confirm: true } });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json().status).toBe("confirmation_required");
    expect(confirmed.json().confirmationId).toBeTruthy();
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(a.file)).toHaveLength(2 * MB);
    expect(await readFile(b.file)).toHaveLength(2 * MB);

    // 带上新预览的令牌后，绑定名单的确认仍可正常生效。
    const verified = await f.app.inject({
      method: "PUT",
      url,
      headers: HOST,
      payload: { limitBytes: 2 * MB, confirm: true, confirmationId: confirmed.json().confirmationId },
    });
    expect(verified.json().status).toBe("saved");
    // 上限 2MB、占用 4MB，只需清理最早的一条；B 必须原样保留。
    expect(f.services.storageCleanup.batchView()?.items.map((item) => item.recordingId)).toEqual([a.id]);
    expect(f.trash.calls).toHaveLength(0);
  });
});

describe("S3 回收站结果不确定时必须立即停止批次", () => {
  it("首次移动返回 unconfirmed：停止批次、暂停自动清理、录像进入待核对", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec1 = await f.makeRecording("unconfirmed-1.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const rec2 = await f.makeRecording("unconfirmed-2.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const rec3 = await f.makeRecording("unconfirmed-3.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch.items).toHaveLength(3);
    f.trash.failures.set(rec1.file, { status: "unconfirmed", reason: "原生回收站操作超时" });

    await f.tickUntilDone(batch.id);

    expect(f.trash.calls).toHaveLength(1);
    expect(f.trash.moved).toHaveLength(0);
    for (const rec of [rec1, rec2, rec3]) expect(await readFile(rec.file)).toHaveLength(2 * MB);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.paused).toBe(true);
    expect(snapshot.pendingReview.map((item) => item.recordingId)).toEqual([rec1.id]);
    const ops = f.services.db.prepare("SELECT status FROM storage_trash_ops WHERE recording_id=?").all(rec1.id) as Array<{ status: string }>;
    expect(ops.map((op) => op.status)).toEqual(["unconfirmed"]);
    expect(snapshot.results.some((item) => item.status === "trashed")).toBe(false);
    // 不得自动重试。
    await f.services.storageCleanup.manualCheck();
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(1);
  });

  it("结果缺失（部分文件没有返回结果）时停止批次", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("missing-result.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const derived = await f.addDerivedFile(rec.id, "missing-result-derived.mp4", 1);
    const other = await f.makeRecording("missing-result-other.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    const original = f.trash.move.bind(f.trash);
    f.trash.move = async (files) => {
      const results = await original(files);
      // 模拟助手漏报其中一条结果。
      return results.filter((result) => result.path !== derived.file);
    };
    await f.tickUntilDone(batch.id);

    expect(f.trash.calls.map(files => files.map(file => file.path))).toEqual([[rec.file], [derived.file]]);
    expect(await readFile(other.file)).toHaveLength(2 * MB);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.paused).toBe(true);
    expect(snapshot.pendingReview.map((item) => item.recordingId)).toContain(rec.id);
  });

  it("部分移动（一条成功一条失败）时停止批次，不继续移动其他录像", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("partial-stop.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const derived = await f.addDerivedFile(rec.id, "partial-stop-derived.mp4", 1);
    const other = await f.makeRecording("partial-stop-other.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    f.trash.failPaths.add(derived.file);
    f.trash.failReasons.set(derived.file, "临时读写错误");
    await f.tickUntilDone(batch.id);

    expect(f.trash.calls.map(files => files.map(file => file.path))).toEqual([[rec.file], [derived.file]]);
    expect(await readFile(other.file)).toHaveLength(2 * MB);
    expect(await readFile(derived.file)).toHaveLength(1 * MB);
  });

  it("设备离线（unsupported）时持久化暂停自动清理", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec1 = await f.makeRecording("offline-1.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const rec2 = await f.makeRecording("offline-2.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    f.trash.failures.set(rec1.file, { status: "unsupported", reason: "当前磁盘不支持系统回收站" });
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    await f.tickUntilDone(batch.id);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.paused).toBe(true);
    expect(await readFile(rec2.file)).toHaveLength(2 * MB);
    expect(f.trash.calls).toHaveLength(1);
  });
});

describe("S4 模拟回收站助手：任何不确定结果都必须报告为 unconfirmed", () => {
  async function fakeHelper(mode: string) {
    const dir = await fixture();
    const helper = path.join(dir.temporary, "fake-helper.cjs");
    await writeFile(
      helper,
      [
        "#!" + process.execPath,
        'let input = "";',
        'process.stdin.on("data", (chunk) => (input += chunk));',
        'process.stdin.on("end", () => {',
        "  const request = JSON.parse(input);",
        '  if (request.command === "probe") { process.stdout.write(JSON.stringify({ version: 1 })); process.exit(0); }',
        "  const files = request.files ?? [];",
        '  if (process.env.FAKE_HELPER_MODE === "move-then-fail") {',
        '    require("node:fs").renameSync(files[0].path, files[0].path + ".moved");',
        '    process.stderr.write("simulated crash after moving the first file");',
        "    process.exit(3);",
        "  }",
        '  if (process.env.FAKE_HELPER_MODE === "timeout") { setTimeout(() => process.exit(0), 60000); return; }',
        '  process.stdout.write(JSON.stringify({ results: [] }));',
        "  process.exit(0);",
        "});",
      ].join("\n"),
    );
    await chmod(helper, 0o755);
    const file = path.join(dir.directory, mode + ".flv");
    await writeFile(file, Buffer.alloc(1024, 7));
    const info = await stat(file, { bigint: true });
    const fingerprint = ["file", info.ino, info.birthtimeNs, info.mtimeNs, info.size].join(":");
    const trash = new PackagedNativeTrash({
      platform: "darwin",
      env: { LIVE_RECORDER_TRASH_HELPER: helper, FAKE_HELPER_MODE: mode },
      probeTimeoutMs: 5_000,
      moveTimeoutMs: 1_000,
    });
    return { dir, file, fingerprint, trash };
  }

  it("助手移动后异常退出：全部结果必须为 unconfirmed，不得报告为 failed", async () => {
    const { file, fingerprint, trash } = await fakeHelper("move-then-fail");
    const results = await trash.move([{ path: file, fingerprint }]);
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("unconfirmed");
  });

  it("助手超时：结果必须为 unconfirmed 且不得报告成功", async () => {
    const { file, fingerprint, trash } = await fakeHelper("timeout");
    const results = await trash.move([{ path: file, fingerprint }]);
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("unconfirmed");
  });

  it("助手报告成功但源文件仍在：必须降级为 unconfirmed", async () => {
    const { dir, file, fingerprint, trash } = await fakeHelper("no-op");
    const helper = path.join(dir.temporary, "lying-helper.cjs");
    await writeFile(
      helper,
      [
        "#!" + process.execPath,
        'let input = "";',
        'process.stdin.on("data", (chunk) => (input += chunk));',
        'process.stdin.on("end", () => {',
        "  const request = JSON.parse(input);",
        '  if (request.command === "probe") { process.stdout.write(JSON.stringify({ version: 1 })); process.exit(0); }',
        "  const files = request.files ?? [];",
        '  process.stdout.write(JSON.stringify({ results: files.map((item) => ({ path: item.path, status: "moved", trashPath: item.path })) }));',
        "  process.exit(0);",
        "});",
      ].join("\n"),
    );
    await chmod(helper, 0o755);
    const lying = new PackagedNativeTrash({
      platform: "darwin",
      env: { LIVE_RECORDER_TRASH_HELPER: helper },
    });
    const results = await lying.move([{ path: file, fingerprint }]);
    expect(results[0]?.status).toBe("unconfirmed");
    expect(await readFile(file)).toHaveLength(1024);
  });
});

describe("S5 文件身份与策略失效", () => {
  it("同名同大小替换后不得移动", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("replaced.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    const before = await readFile(rec.file);
    await writeFile(rec.file, Buffer.alloc(2 * MB, 9));
    const future = new Date(Date.now() + 5_000);
    await utimes(rec.file, future, future);
    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(0);
    const after = await readFile(rec.file);
    expect(after).toHaveLength(before.length);
    expect(after.equals(Buffer.alloc(2 * MB, 9))).toBe(true);
  });

  it("修改无关直播间上限后，旧批次必须失效且不得执行", async () => {
    const f = await fixture();
    await f.services.storageCleanup.setEnabled(true);
    const other = f.services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/9999",
      displayName: "另一个直播间",
    });
    const rec = await f.makeRecording("stale-batch.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    const batch = f.services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([rec.id]);
    // 与本批次无关的策略变更：旧批次仍然存在，但必须失效。
    await f.services.storageCleanup.updateRoomLimit(other.id, 1 * MB, false);
    expect(f.services.storageCleanup.batchView()?.id).toBe(batch.id);

    await f.tickUntilDone(batch.id);
    expect(f.trash.calls).toHaveLength(0);
    expect(await readFile(rec.file)).toHaveLength(2 * MB);
    const row = f.services.db.prepare("SELECT status, reason FROM storage_trash_batches WHERE id=?").get(batch.id) as { status: string; reason: string | null };
    expect(row.status).not.toBe("executing");
    expect(row.reason ?? "").toContain("失效");
  });

  it("重启后未确认的移动不会自动重试", async () => {
    const f = await fixture({ fileBacked: true });
    await f.services.storageCleanup.setEnabled(true);
    const rec = await f.makeRecording("no-retry.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const manifest = f.services.recordingFiles.manifestEntries(rec.id)[0]!;
    const now = f.clock.iso();
    f.services.db
      .prepare(
        "INSERT INTO storage_trash_ops(id,batch_id,recording_id,path,fingerprint,size_bytes,status,error,created_at,updated_at) VALUES ('op-unconfirmed',NULL,?,?,?,?,'unconfirmed','结果待核对',?,?)",
      )
      .run(rec.id, rec.file, manifest.fingerprint, rec.size, now, now);
    await f.services.storageCleanup.reconcile();
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.calls).toHaveLength(0);
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.pendingReview.map((item) => item.recordingId)).toEqual([rec.id]);
    await waitFor(async () => (await readFile(rec.file)).length === 2 * MB);
  });
});
