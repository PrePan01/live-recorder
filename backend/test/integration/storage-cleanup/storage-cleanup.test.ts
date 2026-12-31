import { confirmGlobalLimit, confirmRoomLimit } from "./storage-cleanup-confirm.js";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../../src/api/server.js";
import { DEFAULT_SETTINGS } from "../../../src/config/defaults.js";
import { FakeClock } from "../../../src/core/clock.js";
import { buildServices } from "../../../src/core/services.js";
import type { NativeTrash, TrashMoveRequest, TrashMoveResult } from "../../../src/storage/native-trash.js";

const MB = 1024 * 1024;

class FakeTrash implements NativeTrash {
  moved: TrashMoveRequest[] = [];
  targets = new Map<string, string>();
  failPaths = new Set<string>();
  failReasons = new Map<string, string>();
  unavailable: string | null = null;
  constructor(private readonly root: string) {}
  async availability() {
    return this.unavailable
      ? { available: false, reason: this.unavailable }
      : { available: true };
  }
  async move(files: TrashMoveRequest[]): Promise<TrashMoveResult[]> {
    const results: TrashMoveResult[] = [];
    for (const file of files) {
      if (this.failPaths.has(file.path)) {
        results.push({ path: file.path, status: "failed", reason: this.failReasons.get(file.path) ?? "模拟失败" });
        continue;
      }
      const target = path.join(this.root, "fake-trash", path.basename(file.path) + "-" + this.moved.length);
      await mkdir(path.dirname(target), { recursive: true });
      await rename(file.path, target);
      this.moved.push(file);
      this.targets.set(file.path, target);
      results.push({ path: file.path, status: "moved", trashPath: target });
    }
    return results;
  }
}

describe("storage cleanup", () => {
  let temporary: string;
  let directory: string;
  let clock: FakeClock;
  let services: ReturnType<typeof buildServices>;
  let app: ReturnType<typeof buildApp>["app"];
  let trash: FakeTrash;
  let roomId: string;

  beforeEach(async () => {
    temporary = await mkdtemp(path.join(os.tmpdir(), "storage-cleanup-"));
    directory = path.join(temporary, "recordings");
    await mkdir(directory, { recursive: true });
    clock = new FakeClock(new Date("2026-08-28T00:00:00.000Z").getTime());
    services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save({
      ...structuredClone(DEFAULT_SETTINGS),
      recordingDirectory: directory,
    });
    trash = new FakeTrash(temporary);
    services.storageCleanup.setNative(trash);
    ({ app } = buildApp(services));
    roomId = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/1234",
      displayName: "测试直播间",
    }).id;
  });

  afterEach(async () => {
    await app.close();
    services.storageCleanup.dispose();
    await rm(temporary, { recursive: true, force: true });
  });

  async function makeRecording(
    name: string,
    sizeMb: number,
    startedAt: string,
    endedAt: string,
  ) {
    const file = path.join(directory, name);
    const content = Buffer.alloc(sizeMb * MB, 1);
    await writeFile(file, content);
    const row = services.recordings.create({
      roomId,
      roomName: "测试直播间",
      platform: "bilibili",
      streamSessionId: null,
      streamTitle: name,
    });
    services.recordings.update(row.id, {
      state: "completed",
      filePath: file,
      fileSizeBytes: content.length,
      startedAt,
      endedAt,
    });
    await services.recordingFiles.settle(row.id);
    return { id: row.id, file, size: content.length };
  }

  async function tickUntilDone(batchId: string) {
    // First visible tick establishes the server-side lease.
    let batch = await services.storageCleanup.tick(batchId);
    for (let i = 0; i < 61 && batch && batch.status === "pending"; i += 1) {
      clock.advance(1000);
      batch = await services.storageCleanup.tick(batchId);
    }
    // Allow the asynchronous move operation to finish.
    for (let i = 0; i < 50; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const row = services.db
        .prepare("SELECT status FROM storage_trash_batches WHERE id=?")
        .get(batchId) as { status: string };
      if (row.status === "completed") break;
    }
    return batch;
  }

  it("hides only confirmed missing protected videos and restores them without re-protecting", async () => {
    const rec = await makeRecording("keep.mp4", 1, clock.iso(), clock.iso());
    const cleanup = services.storageCleanup;
    const initial = await cleanup.protectRecording(rec.id);
    expect(initial.protected).toMatchObject([{ recordingId: rec.id, availability: "available" }]);

    const moved = directory + "-moved";
    await rename(directory, moved);
    expect((await cleanup.snapshot()).protected).toEqual([]);
    expect(services.recordingFiles.manifestEntries(rec.id)[0]?.state).toBe("present");

    await mkdir(directory);
    await writeFile(rec.file, "different file");
    expect((await cleanup.snapshot()).protected).toMatchObject([{ availability: "unknown" }]);
    await rm(directory, { recursive: true });
    await rename(moved, directory);
    expect((await cleanup.snapshot()).protected).toEqual(initial.protected);
    expect(trash.moved).toEqual([]);
  });

  it("previews, counts down, moves video to recycle bin and preserves history", async () => {
    await services.storageCleanup.setEnabled(true);
    const rec = await makeRecording("one.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    // 3MB limit leaves > limit only when limit is below 2MB.
    const preview = await services.storageCleanup.updateGlobalLimit(1 * MB, false);
    expect(preview.status).toBe("confirmation_required");
    if (preview.status === "confirmation_required") {
      expect(preview.candidateCount).toBe(1);
      expect(preview.candidates[0]?.recordingId).toBe(rec.id);
    }
    expect(services.storageCleanup.globalLimit()).toBe(0);

    const saved = await confirmGlobalLimit(services.storageCleanup, 1 * MB);
    expect(saved.status).toBe("saved");
    const batch = services.storageCleanup.batchView();
    expect(batch?.items).toHaveLength(1);
    expect(batch?.items[0]?.recordingId).toBe(rec.id);
    expect(batch?.remainingMs).toBe(60_000);
    expect(await readFile(rec.file)).toBeTruthy();

    // Hiding the page for a long time neither expires nor loses the files.
    clock.advance(31_000);
    const paused = await services.storageCleanup.tick(batch!.id);
    expect(paused?.status).toBe("pending");
    expect(paused?.remainingMs).toBe(60_000);
    expect(trash.moved).toHaveLength(0);

    await tickUntilDone(batch!.id);
    expect(trash.moved).toHaveLength(1);
    await expect(readFile(rec.file)).rejects.toMatchObject({ code: "ENOENT" });

    const history = services.recordings.list().items;
    expect(history.find((item) => item.id === rec.id)?.trash?.status).toBe("complete");
    const snapshot = await services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(0);
    expect(snapshot.occupancy.pendingTrashBytes).toBe(rec.size);
    expect(snapshot.results[0]).toMatchObject({
      status: "trashed",
      recordingTitle: "one.flv",
      roomName: "测试直播间",
      fileNames: ["one.flv"],
      movedBytes: rec.size,
    });
  });

  it("stops before moving when a file is replaced and protects removed items", async () => {
    await services.storageCleanup.setEnabled(true);
    const first = await makeRecording("old.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const second = await makeRecording("new.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    const preview = await services.storageCleanup.updateGlobalLimit(1 * MB, false);
    expect(preview.status).toBe("confirmation_required");
    await confirmGlobalLimit(services.storageCleanup, 1 * MB);
    let batch = services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([first.id, second.id]);

    // Remove the older recording: it becomes long-term protected and the countdown is untouched.
    const afterRemove = await services.storageCleanup.removeBatchItem(batch.id, first.id);
    expect(afterRemove?.items.map((item) => item.recordingId)).toEqual([second.id]);
    expect(services.storageCleanup.batchView()?.remainingMs).toBe(batch.remainingMs);

    // Replace the second file after the preview without re-registering it:
    // identity check must keep it and it must not immediately re-enter preview.
    await writeFile(second.file, Buffer.alloc(2 * MB, 2));
    await tickUntilDone(batch.id);
    expect(trash.moved).toHaveLength(0);
    expect(await readFile(second.file)).toBeTruthy();
    expect(services.storageCleanup.batchView()).toBeNull();
    await services.storageCleanup.manualCheck();
    expect(services.storageCleanup.batchView()).toBeNull();
    const snapshot = await services.storageCleanup.snapshot();
    expect(snapshot.batch).toBeNull();
    expect(snapshot.protected.map((item) => item.recordingId)).toContain(first.id);

    // Once the replacement identity is re-registered it can be previewed again;
    // the manually protected recording still never returns.
    await services.recordingFiles.trackVideoFile(second.id, second.file, "primary");
    await services.storageCleanup.manualCheck();
    const nextBatch = services.storageCleanup.batchView();
    expect(nextBatch?.status).toBe("pending");
    expect(nextBatch?.remainingMs).toBe(60_000);
    expect(nextBatch?.items.map((item) => item.recordingId) ?? []).not.toContain(first.id);
    expect(nextBatch?.items.map((item) => item.recordingId) ?? []).toContain(second.id);
  });

  it("records partial moves across a video group without deleting remaining files", async () => {
    await services.storageCleanup.setEnabled(true);
    const rec = await makeRecording("group.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    const derived = path.join(directory, "group-derive.mp4");
    await writeFile(derived, Buffer.alloc(1 * MB, 3));
    await services.recordingFiles.trackVideoFile(rec.id, derived, "derived");
    trash.failPaths.add(derived);

    await services.storageCleanup.updateGlobalLimit(1 * MB, false);
    await confirmGlobalLimit(services.storageCleanup, 1 * MB);
    const batch = services.storageCleanup.batchView()!;
    expect(batch.totalFiles).toBe(2);
    await tickUntilDone(batch.id);

    expect(trash.moved).toHaveLength(1);
    await expect(readFile(rec.file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(derived)).toBeTruthy();
    const row = services.recordings.get(rec.id)!;
    expect(row.trash?.status).toBe("partial");
    expect(row.trash?.movedFiles).toEqual([rec.file]);
    const snapshot = await services.storageCleanup.snapshot();
    expect(snapshot.occupancy.pendingTrashBytes).toBe(2 * MB);
    expect(snapshot.occupancy.heldBytes).toBe(1 * MB);
    expect(snapshot.results[0]).toMatchObject({
      status: "partial",
      recordingTitle: "group.flv",
      roomName: "测试直播间",
      fileNames: ["group.flv"],
      movedBytes: 2 * MB,
    });
  });

  it("does not move anything when the native helper is unavailable", async () => {
    await services.storageCleanup.setEnabled(true);
    const rec = await makeRecording("keep.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    trash.unavailable = "本机回收站助手缺失";
    await services.storageCleanup.updateGlobalLimit(1 * MB, false);
    const saved = await confirmGlobalLimit(services.storageCleanup, 1 * MB);
    expect(saved.status).toBe("saved");
    expect(services.storageCleanup.batchView()).toBeNull();
    expect(await readFile(rec.file)).toBeTruthy();
    const snapshot = await services.storageCleanup.snapshot();
    expect(snapshot.native.available).toBe(false);
    expect(snapshot.occupancy.heldBytes).toBe(2 * MB);
  });
  it("stops the round after a permission failure, keeps files and reports the reason", async () => {
    await services.storageCleanup.setEnabled(true);
    const rec = await makeRecording("locked.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    trash.failPaths.add(rec.file);
    trash.failReasons.set(rec.file, "permission denied: locked by system");
    await services.storageCleanup.updateGlobalLimit(1 * MB, false);
    await confirmGlobalLimit(services.storageCleanup, 1 * MB);
    const batch = services.storageCleanup.batchView()!;
    await tickUntilDone(batch.id);

    expect(await readFile(rec.file)).toBeTruthy();
    expect(trash.moved).toHaveLength(0);
    expect(services.storageCleanup.batchView()).toBeNull();
    const snapshot = await services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(rec.size);
    expect(snapshot.results[0]?.status).toBe("not_moved");
    expect(snapshot.results[0]?.reason).toContain("permission denied");
    expect(snapshot.results[0]?.recordingTitle).toBe("locked.flv");
    expect(snapshot.results[0]?.fileNames).toEqual(["locked.flv"]);
    expect(snapshot.lastReason).toContain("permission denied");
  });

  it("selects per-room limits first, then uses the global limit without extra room moves", async () => {
    await services.storageCleanup.setEnabled(true);
    const roomB = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/9999",
      displayName: "另一房间",
    }).id;
    const a1 = await makeRecording("a1.flv", 5, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    const a2 = await makeRecording("a2.flv", 5, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const bFile = path.join(directory, "b1.flv");
    await writeFile(bFile, Buffer.alloc(5 * MB, 4));
    const bRow = services.recordings.create({
      roomId: roomB,
      roomName: "另一房间",
      platform: "bilibili",
      streamSessionId: null,
      streamTitle: "b1.flv",
    });
    services.recordings.update(bRow.id, {
      state: "completed",
      filePath: bFile,
      fileSizeBytes: 5 * MB,
      startedAt: "2026-08-24T00:00:00.000Z",
      endedAt: "2026-08-24T01:00:00.000Z",
    });
    await services.recordingFiles.settle(bRow.id);

    // Set the room limit first: it selects A's oldest recording.
    const roomPreview = await services.storageCleanup.updateRoomLimit(roomId, 5 * MB, false);
    expect(roomPreview.status).toBe("confirmation_required");
    await confirmRoomLimit(services.storageCleanup, roomId, 5 * MB);
    expect(services.storageCleanup.batchView()?.items.map((item) => item.recordingId)).toEqual([a1.id]);

    // Adding a global limit (11 MB) is already satisfied after the room move
    // (10 MB total). B is older than A1, so a global-first selection would
    // wrongly have picked B as an extra recording.
    const globalPreview = await services.storageCleanup.updateGlobalLimit(11 * MB, false);
    expect(globalPreview.status).toBe("confirmation_required");
    await confirmGlobalLimit(services.storageCleanup, 11 * MB);
    const batch = services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([a1.id]);
    expect(batch?.items[0]?.hitScope).toBe("room:" + roomId);
    expect(batch?.items[0]?.sizeBytes).toBe(5 * MB);
    expect(batch?.items.map((item) => item.recordingId)).not.toContain(bRow.id);
    expect(a2.id).not.toBe(a1.id);
  });

  it("keeps room limits active when global is 0 and global active when room is 0", async () => {
    await services.storageCleanup.setEnabled(true);
    const a = await makeRecording("ra.flv", 2, "2026-08-25T00:00:00.000Z", "2026-08-25T01:00:00.000Z");
    await services.storageCleanup.updateRoomLimit(roomId, 1 * MB, false);
    await confirmRoomLimit(services.storageCleanup, roomId, 1 * MB);
    let batch = services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([a.id]);
    // Clear global (already 0) and room limit.
    await services.storageCleanup.updateRoomLimit(roomId, 0, false);
    expect(services.storageCleanup.roomLimit(roomId)).toBe(0);
    expect(services.storageCleanup.batchView()).toBeNull();

    // Room 0 still constrained by positive global.
    await services.storageCleanup.updateGlobalLimit(1 * MB, false);
    await confirmGlobalLimit(services.storageCleanup, 1 * MB);
    batch = services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([a.id]);
    expect(batch?.items[0]?.hitScope).toBe("global");
  });

  it("re-adopts only an identity-verified restored file and ignores a replacement", async () => {
    await services.storageCleanup.setEnabled(true);
    const rec = await makeRecording("restore.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await services.storageCleanup.updateGlobalLimit(1 * MB, false);
    await confirmGlobalLimit(services.storageCleanup, 1 * MB);
    const batch = services.storageCleanup.batchView()!;
    await tickUntilDone(batch.id);
    const trashedTo = trash.targets.get(rec.file)!;

    // A different file appearing at the old path must not be adopted.
    await writeFile(rec.file, Buffer.alloc(2 * MB, 9));
    let snapshot = await services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(0);
    expect(snapshot.occupancy.pendingTrashBytes).toBe(rec.size);
    expect(services.recordings.get(rec.id)?.trash?.status).toBe("complete");
    await rm(rec.file);

    // Restoring the original file keeps its identity and becomes managed again.
    await rename(trashedTo, rec.file);
    snapshot = await services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(rec.size);
    expect(snapshot.occupancy.pendingTrashBytes).toBe(0);
    expect(services.recordings.get(rec.id)?.trash).toBeUndefined();
  });

  it("cancels and pauses globally from one window and resumes without moving immediately", async () => {
    await services.storageCleanup.setEnabled(true);
    const rec = await makeRecording("pause.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await services.storageCleanup.updateGlobalLimit(1 * MB, false);
    await confirmGlobalLimit(services.storageCleanup, 1 * MB);
    const batch = services.storageCleanup.batchView()!;
    await services.storageCleanup.batchCancel(batch.id);
    expect(services.storageCleanup.batchView()).toBeNull();
    expect((await services.storageCleanup.snapshot()).paused).toBe(true);
    expect(await readFile(rec.file)).toBeTruthy();

    // Resume only recalculates and presents a new full countdown.
    const resumed = await services.storageCleanup.resume();
    expect(resumed.paused).toBe(false);
    expect(resumed.batch?.remainingMs).toBe(60_000);
    expect(trash.moved).toHaveLength(0);
  });

  it("executes a pending batch immediately without waiting for the countdown", async () => {
    await services.storageCleanup.setEnabled(true);
    const rec = await makeRecording("now.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await services.storageCleanup.updateGlobalLimit(1 * MB, false);
    await confirmGlobalLimit(services.storageCleanup, 1 * MB);
    const batch = services.storageCleanup.batchView()!;
    expect(batch.status).toBe("pending");
    expect(batch.remainingMs).toBe(60_000);

    const response = await app.inject({
      method: "POST",
      url: `/api/v1/settings/storage/batch/${batch.id}/execute`,
      headers: { host: "127.0.0.1:43120" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().batch.status).toBe("executing");
    expect(trash.moved).toHaveLength(0);

    for (let i = 0; i < 50; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const row = services.db
        .prepare("SELECT status FROM storage_trash_batches WHERE id=?")
        .get(batch.id) as { status: string };
      if (row.status === "completed") break;
    }
    expect(trash.moved).toHaveLength(1);
    await expect(readFile(rec.file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(services.recordings.get(rec.id)?.trash?.status).toBe("complete");
    expect((await services.storageCleanup.snapshot()).occupancy.heldBytes).toBe(0);

    await expect(services.storageCleanup.executeBatchNow(batch.id)).rejects.toMatchObject({
      code: "CONFIG_INVALID",
    });
    await expect(services.storageCleanup.executeBatchNow("missing")).rejects.toMatchObject({
      code: "RESOURCE_NOT_FOUND",
    });
  });

  it("resumes the countdown from the remaining time after window reactivation", async () => {
    await services.storageCleanup.setEnabled(true);
    const rec = await makeRecording(
      "resume.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await services.storageCleanup.updateGlobalLimit(1 * MB, false);
    await confirmGlobalLimit(services.storageCleanup, 1 * MB);
    const batch = services.storageCleanup.batchView()!;
    expect(batch.remainingMs).toBe(60_000);

    await services.storageCleanup.tick(batch.id);
    for (let i = 0; i < 5; i += 1) {
      clock.advance(1000);
      await services.storageCleanup.tick(batch.id);
    }
    expect(services.storageCleanup.batchView()?.remainingMs).toBe(55_000);

    const pauseResponse = await app.inject({
      method: "POST",
      url: `/api/v1/settings/storage/batch/${batch.id}/pause-countdown`,
      headers: { host: "127.0.0.1:43120" },
    });
    expect(pauseResponse.statusCode).toBe(200);
    expect(pauseResponse.json().batch.remainingMs).toBe(55_000);
    expect(trash.moved).toHaveLength(0);

    // Window inactive for a long time, then reactivated: keep 55s, not 60s.
    clock.advance(20_000);
    const resumed = await services.storageCleanup.tick(batch.id);
    expect(resumed?.status).toBe("pending");
    expect(resumed?.remainingMs).toBe(55_000);
    expect(trash.moved).toHaveLength(0);

    clock.advance(1000);
    const next = await services.storageCleanup.tick(batch.id);
    expect(next?.remainingMs).toBe(54_000);

    // Without an explicit pause (e.g. client disconnects), a long gap still
    // preserves the remaining time instead of resetting or expiring it.
    clock.advance(20_000);
    const afterGap = await services.storageCleanup.tick(batch.id);
    expect(afterGap?.remainingMs).toBe(54_000);
    expect(await readFile(rec.file)).toBeTruthy();
  });

  it("defaults to off, toggles without losing manual settings, and blocks cleanup while off", async () => {
    const rec = await makeRecording("toggle.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    let snapshot = await services.storageCleanup.snapshot();
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.batch).toBeNull();

    // Saving a limit while off persists the policy without previewing or moving.
    const saved = await services.storageCleanup.updateGlobalLimit(1 * MB, false);
    expect(saved.status).toBe("saved");
    if (saved.status === "saved") expect(saved.snapshot.enabled).toBe(false);
    expect(services.storageCleanup.globalLimit()).toBe(1 * MB);
    expect(services.storageCleanup.batchView()).toBeNull();
    expect(await readFile(rec.file)).toBeTruthy();

    // Manual checks cannot schedule batches while off.
    const checked = await services.storageCleanup.manualCheck();
    expect(checked.batch).toBeNull();
    expect(await readFile(rec.file)).toBeTruthy();

    const invalid = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/storage/enabled",
      payload: { enabled: "yes" },
      headers: { host: "127.0.0.1:43120" },
    });
    expect(invalid.statusCode).toBeGreaterThanOrEqual(400);
    expect(invalid.statusCode).toBeLessThan(500);

    // Enabling runs the preserved manual settings and creates a preview batch.
    const enableResponse = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/storage/enabled",
      payload: { enabled: true },
      headers: { host: "127.0.0.1:43120" },
    });
    expect(enableResponse.statusCode).toBe(200);
    const enabled = enableResponse.json();
    expect(enabled.enabled).toBe(true);
    expect(enabled.batch?.items.map((item: { recordingId: string }) => item.recordingId)).toEqual([rec.id]);
    expect(enabled.global.limitBytes).toBe(1 * MB);

    // Disabling cancels the pending preview and blocks explicit execution.
    const pendingId = enabled.batch.id as string;
    const disabled = await services.storageCleanup.setEnabled(false);
    expect(disabled.enabled).toBe(false);
    expect(disabled.batch).toBeNull();
    expect(disabled.global.limitBytes).toBe(1 * MB);
    expect(services.storageCleanup.batchView()).toBeNull();
    expect(await readFile(rec.file)).toBeTruthy();
    await expect(services.storageCleanup.executeBatchNow(pendingId)).rejects.toMatchObject({
      code: "CONFIG_INVALID",
    });

    // Re-enabling schedules again, then protection survives another toggle.
    const reenabled = await services.storageCleanup.setEnabled(true);
    expect(reenabled.batch?.items.map((item) => item.recordingId)).toEqual([rec.id]);
    await services.storageCleanup.removeBatchItem(reenabled.batch!.id, rec.id);
    const disabledAgain = await services.storageCleanup.setEnabled(false);
    expect(disabledAgain.protected.map((item) => item.recordingId)).toContain(rec.id);
    expect(disabledAgain.global.limitBytes).toBe(1 * MB);
    const reenabledAfterProtect = await services.storageCleanup.setEnabled(true);
    expect(reenabledAfterProtect.protected.map((item) => item.recordingId)).toContain(rec.id);
    expect(reenabledAfterProtect.global.limitBytes).toBe(1 * MB);
    expect(reenabledAfterProtect.batch).toBeNull();
  });

  it("stops an executing round when auto cleanup is disabled", async () => {
    await services.storageCleanup.setEnabled(true);
    const first = await makeRecording("stop-old.flv", 2, "2026-08-26T00:00:00.000Z", "2026-08-26T01:00:00.000Z");
    const second = await makeRecording("stop-new.flv", 2, "2026-08-27T00:00:00.000Z", "2026-08-27T01:00:00.000Z");
    await confirmGlobalLimit(services.storageCleanup, 1 * MB);
    const batch = services.storageCleanup.batchView()!;
    expect(batch.items.map((item) => item.recordingId)).toEqual([first.id, second.id]);

    let releaseMove: () => void = () => {};
    let markMoveStarted: () => void = () => {};
    const moveStarted = new Promise<void>((resolve) => {
      markMoveStarted = resolve;
    });
    const originalMove = trash.move.bind(trash);
    trash.move = async (files) => {
      markMoveStarted();
      await new Promise<void>((resolve) => {
        releaseMove = resolve;
      });
      return originalMove(files);
    };

    const executing = await services.storageCleanup.executeBatchNow(batch.id);
    expect(executing?.status).toBe("executing");
    await moveStarted;
    const disabled = await services.storageCleanup.setEnabled(false);
    expect(disabled.enabled).toBe(false);
    releaseMove();

    for (let i = 0; i < 50; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const row = services.db
        .prepare("SELECT status FROM storage_trash_batches WHERE id=?")
        .get(batch.id) as { status: string };
      if (row.status === "completed") break;
    }
    expect(trash.moved).toHaveLength(1);
    await expect(readFile(first.file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(second.file)).toBeTruthy();
    const snapshot = await services.storageCleanup.snapshot();
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.batch).toBeNull();
  });

  it("keeps only the latest 100 cleanup results and deletes older rows", async () => {
    const cleanup = services.storageCleanup as unknown as {
      recordResult(input: {
        batchId: string | null;
        recordingId: string | null;
        roomId: string | null;
        recordingTitle: string | null;
        roomName: string | null;
        fileNames: string[];
        status: "trashed" | "partial" | "not_moved";
        movedFiles: number;
        totalFiles: number;
        movedBytes: number;
        reason: string | null;
      }): void;
    };
    for (let i = 0; i < 105; i += 1) {
      clock.advance(1000);
      cleanup.recordResult({
        batchId: null,
        recordingId: `rec-${i}`,
        roomId: null,
        recordingTitle: `录像 ${i}`,
        roomName: "测试直播间",
        fileNames: [`file-${i}.flv`],
        status: "trashed",
        movedFiles: 1,
        totalFiles: 1,
        movedBytes: i + 1,
        reason: null,
      });
    }
    const count = (
      services.db
        .prepare("SELECT COUNT(*) AS c FROM storage_cleanup_results")
        .get() as { c: number }
    ).c;
    expect(count).toBe(100);
    const snapshot = await services.storageCleanup.snapshot();
    expect(snapshot.results).toHaveLength(100);
    expect(snapshot.results[0]?.recordingId).toBe("rec-104");
    expect(snapshot.results.map((item) => item.recordingId)).not.toContain("rec-0");
    expect(snapshot.results.map((item) => item.recordingId)).toContain("rec-5");
  });
});
