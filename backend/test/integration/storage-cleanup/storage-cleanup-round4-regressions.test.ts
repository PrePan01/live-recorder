import { confirmGlobalLimit, confirmRoomLimit } from "./storage-cleanup-confirm.js";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PIPELINE_CONFIG } from "../../../src/types/settings.js";
import {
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
  await waitFor(() => !f.services.pipeline.busy);
}

async function waitBatchCompleted(f: StorageFixture, batchId: string) {
  await waitFor(() => {
    const row = f.services.db
      .prepare("SELECT status FROM storage_trash_batches WHERE id=?")
      .get(batchId) as { status: string } | undefined;
    return row?.status === "completed";
  });
}

function manifestRow(f: StorageFixture, recordingId: string, filePath: string) {
  return f.services.recordingFiles
    .manifestEntries(recordingId)
    .find((row) => row.path === filePath);
}

function pipelineConfig(overrides: Record<string, unknown>) {
  return {
    ...structuredClone(DEFAULT_PIPELINE_CONFIG),
    verify: false,
    exportCover: false,
    exportAudio: false,
    exportDanmaku: false,
    segmentSeconds: 0,
    maxConcurrency: 1,
    ...overrides,
  };
}

async function seedTrackedArtifact(
  f: StorageFixture,
  recordingId: string,
  filePath: string,
  sizeBytes: number,
  role: "primary" | "derived",
) {
  await writeFile(filePath, Buffer.alloc(sizeBytes, 1));
  await f.services.recordingFiles.trackVideoFile(recordingId, filePath, role);
  const row = manifestRow(f, recordingId, filePath);
  if (!row) throw new Error("夹具未能登记可信产物");
  return row;
}

async function replaceAtSamePath(filePath: string, backupPath: string, sizeBytes: number) {
  await rename(filePath, backupPath);
  await writeFile(filePath, Buffer.alloc(sizeBytes, 9));
}

async function resumeToFailure(f: StorageFixture, runId: string) {
  expect(await f.services.pipeline.resumeRunById(runId)).toBe(true);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (f.services.pipeline.repo.getRun(runId)?.status === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const failedRun = f.services.pipeline.repo.getRun(runId);
  const artifacts = f.services.pipeline.repo.listArtifacts(runId).map((item) => ({
    step: item.step,
    status: item.status,
    error: item.error,
  }));
  expect(failedRun?.status, JSON.stringify({ artifacts })).toBe("failed");
  await waitFor(() => !f.services.pipeline.busy, 5000);
}

afterEach(async () => {
  for (const item of fixtures.splice(0).reverse()) await item.close();
});

describe("P0-1 后处理断点续跑不得用被替换产物覆盖可信身份", () => {
  it("归档续跑遇到被替换的同大小产物时失败、不覆盖原指纹且不提供清理资格", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "r4-archive.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const archiveDir = path.join(f.temporary, "archive");
    await mkdir(archiveDir, { recursive: true });
    const archivePath = path.join(archiveDir, "r4-archive.flv");
    const original = await seedTrackedArtifact(
      f,
      rec.id,
      archivePath,
      2 * MB,
      "derived",
    );
    await replaceAtSamePath(
      archivePath,
      path.join(f.temporary, "r4-archive-original.flv"),
      2 * MB,
    );
    const replacement = await readFile(archivePath);

    const run = f.services.pipeline.repo.createRun({
      recordingId: rec.id,
      configSnapshot: pipelineConfig({
        outputFormat: "source",
        crf: null,
        archiveDirectory: archiveDir,
      }) as never,
    });
    const artifact = f.services.pipeline.repo.createArtifact({
      runId: run.id,
      step: "archive",
    });
    f.services.pipeline.repo.setArtifact(artifact.id, {
      status: "ok",
      path: archivePath,
      sizeBytes: 2 * MB,
    });

    await resumeToFailure(f, run.id);

    const savedArtifact = f.services.pipeline.repo.artifact(artifact.id);
    expect(savedArtifact?.status).toBe("failed");
    expect(savedArtifact?.error).toContain("历史归档产物身份校验失败");
    expect(savedArtifact?.error).toContain("已保留原文件与可信记录");
    expect(f.services.pipeline.repo.getRun(run.id)?.status).toBe("failed");
    expect((await readFile(archivePath)).equals(replacement)).toBe(true);
    const manifest = manifestRow(f, rec.id, archivePath);
    expect(manifest?.fingerprint).toBe(original.fingerprint);
    expect(manifest?.size_bytes).toBe(original.size_bytes);
    expect(manifest?.state).toBe("present");
    expect(
      f.services.db
        .prepare("SELECT COUNT(*) AS c FROM upload_jobs")
        .get(),
    ).toEqual({ c: 0 });

    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 1 * MB);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.services.storageCleanup.batchView()).toBeNull();
    expect(f.trash.moved).toEqual([]);
    expect((await readFile(archivePath)).equals(replacement)).toBe(true);
    expect(await readFile(rec.file)).toBeTruthy();
  });

  it("格式转换续跑遇到被替换产物时失败且不切换录像路径、不覆盖指纹", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "r4-convert.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const convertedPath = path.join(f.directory, "r4-convert.mp4");
    const original = await seedTrackedArtifact(
      f,
      rec.id,
      convertedPath,
      2 * MB,
      "primary",
    );
    await replaceAtSamePath(
      convertedPath,
      path.join(f.temporary, "r4-convert-original.mp4"),
      2 * MB,
    );
    const replacement = await readFile(convertedPath);

    const run = f.services.pipeline.repo.createRun({
      recordingId: rec.id,
      configSnapshot: pipelineConfig({
        outputFormat: "mp4",
        crf: null,
        archiveDirectory: "",
        deleteSourceAfterConvert: false,
      }) as never,
    });
    const artifact = f.services.pipeline.repo.createArtifact({
      runId: run.id,
      step: "convert",
    });
    f.services.pipeline.repo.setArtifact(artifact.id, {
      status: "ok",
      path: convertedPath,
      sizeBytes: 2 * MB,
    });

    await resumeToFailure(f, run.id);

    const savedArtifact = f.services.pipeline.repo.artifact(artifact.id);
    expect(savedArtifact?.status).toBe("failed");
    expect(savedArtifact?.error).toContain("历史格式转换产物身份校验失败");
    expect(f.services.recordings.get(rec.id)?.filePath).toBe(rec.file);
    expect((await readFile(convertedPath)).equals(replacement)).toBe(true);
    expect(manifestRow(f, rec.id, convertedPath)?.fingerprint).toBe(
      original.fingerprint,
    );
    expect(
      f.services.db
        .prepare("SELECT COUNT(*) AS c FROM upload_jobs")
        .get(),
    ).toEqual({ c: 0 });
  });

  it("压缩续跑遇到被替换产物时失败并把录像路径回退到可信源文件", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "r4-compress.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const compressedPath = path.join(f.directory, "r4-compress-compressed.flv");
    const original = await seedTrackedArtifact(
      f,
      rec.id,
      compressedPath,
      2 * MB,
      "primary",
    );
    await replaceAtSamePath(
      compressedPath,
      path.join(f.temporary, "r4-compress-original.flv"),
      2 * MB,
    );
    const replacement = await readFile(compressedPath);
    f.services.recordings.update(rec.id, {
      filePath: compressedPath,
      fileSizeBytes: 2 * MB,
    });
    expect(
      await f.services.recordingFiles.verifyTrackedVideoFile(rec.id, compressedPath),
    ).toMatchObject({ ok: false });

    const run = f.services.pipeline.repo.createRun({
      recordingId: rec.id,
      configSnapshot: pipelineConfig({
        outputFormat: "source",
        crf: 23,
        archiveDirectory: "",
      }) as never,
    });
    const artifact = f.services.pipeline.repo.createArtifact({
      runId: run.id,
      step: "compress",
    });
    f.services.pipeline.repo.setArtifact(artifact.id, {
      status: "ok",
      path: compressedPath,
      sizeBytes: 2 * MB,
    });

    await resumeToFailure(f, run.id);

    const savedArtifact = f.services.pipeline.repo.artifact(artifact.id);
    expect(savedArtifact?.status).toBe("failed");
    expect(savedArtifact?.error).toContain("历史压缩产物身份校验失败");
    const recording = f.services.recordings.get(rec.id);
    expect(recording?.filePath).toBe(rec.file);
    expect(recording?.fileSizeBytes).toBe(rec.size);
    expect((await readFile(compressedPath)).equals(replacement)).toBe(true);
    expect(manifestRow(f, rec.id, compressedPath)?.fingerprint).toBe(
      original.fingerprint,
    );
    expect(manifestRow(f, rec.id, rec.file)?.state).toBe("present");
    expect(
      f.services.db
        .prepare("SELECT COUNT(*) AS c FROM upload_jobs")
        .get(),
    ).toEqual({ c: 0 });
  });

  it("缺少可信身份记录的历史归档产物保守失败且不被登记为清单文件", async () => {
    const f = await fixture();
    const rec = await f.makeRecording(
      "r4-untracked.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const archiveDir = path.join(f.temporary, "archive");
    await mkdir(archiveDir, { recursive: true });
    const legacyArchive = path.join(archiveDir, "legacy-archive.flv");
    await writeFile(legacyArchive, Buffer.alloc(1 * MB, 5));
    const beforeManifest = f.services.recordingFiles
      .manifestEntries(rec.id)
      .map((row) => ({ path: row.path, fingerprint: row.fingerprint }));

    const run = f.services.pipeline.repo.createRun({
      recordingId: rec.id,
      configSnapshot: pipelineConfig({
        outputFormat: "source",
        crf: null,
        archiveDirectory: archiveDir,
      }) as never,
    });
    const artifact = f.services.pipeline.repo.createArtifact({
      runId: run.id,
      step: "archive",
    });
    f.services.pipeline.repo.setArtifact(artifact.id, {
      status: "ok",
      path: legacyArchive,
      sizeBytes: 1 * MB,
    });

    await resumeToFailure(f, run.id);

    const savedArtifact = f.services.pipeline.repo.artifact(artifact.id);
    expect(savedArtifact?.status).toBe("failed");
    expect(savedArtifact?.error).toContain("历史产物缺少可信身份记录");
    expect(f.services.recordings.get(rec.id)?.pipelineStatus).toBe("failed");
    expect(manifestRow(f, rec.id, legacyArchive)).toBeUndefined();
    expect(
      f.services.recordingFiles
        .manifestEntries(rec.id)
        .map((row) => ({ path: row.path, fingerprint: row.fingerprint })),
    ).toEqual(beforeManifest);
    expect((await readFile(legacyArchive)).length).toBe(1 * MB);
    expect(
      f.services.db
        .prepare("SELECT COUNT(*) AS c FROM upload_jobs")
        .get(),
    ).toEqual({ c: 0 });
  });
});

describe("P0-2 占用统计与目录快照必须来自一致的文件状态", () => {
  it("扫描后快照前删除文件时重试并获得一致结果，不再多清理", async () => {
    const f = await fixture();
    const a = await f.makeRecording(
      "r4-gap-a.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T01:00:00.000Z",
    );
    const b = await f.makeRecording(
      "r4-gap-b.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 3 * MB);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([a.id]);

    const internal = f.services.storageCleanup as unknown as {
      occupancyService: {
        collect: (...args: unknown[]) => Promise<unknown>;
        createWatch: (...args: unknown[]) => Promise<unknown>;
      };
    };
    const occupancy = internal.occupancyService;
    const originalCollect = occupancy.collect.bind(occupancy);
    const originalCreateWatch = occupancy.createWatch.bind(occupancy);
    let collectCalls = 0;
    let watchCalls = 0;
    occupancy.collect = async (...args: unknown[]) => {
      collectCalls += 1;
      return originalCollect(...args);
    };
    occupancy.createWatch = async (...args: unknown[]) => {
      watchCalls += 1;
      if (watchCalls === 1) await rm(b.file);
      return originalCreateWatch(...args);
    };

    await f.services.storageCleanup.executeBatchNow(batch!.id);
    await idle(f);
    await waitBatchCompleted(f, batch!.id);

    // Two consistent-snapshot attempts plus one post-batch replan collect.
    expect(watchCalls).toBe(2);
    expect(collectCalls).toBe(3);
    expect(f.trash.moved).toEqual([]);
    expect(await readFile(a.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(2 * MB);
    expect(
      snapshot.results.find((item) => item.recordingId === a.id),
    ).toMatchObject({
      status: "not_moved",
      movedFiles: 0,
      movedBytes: 0,
    });
    expect(
      snapshot.results.find((item) => item.recordingId === a.id)?.reason,
    ).toContain("占用已恢复至上限以内");
  });

  it("目录持续变化导致无法获得一致结果时有限重试后停止并保留录像", async () => {
    const f = await fixture();
    const a = await f.makeRecording(
      "r4-unstable-a.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T02:00:00.000Z",
    );
    await f.makeRecording(
      "r4-unstable-b.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 3 * MB);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([a.id]);

    const internal = f.services.storageCleanup as unknown as {
      occupancyService: {
        collect: (...args: unknown[]) => Promise<unknown>;
        createWatch: (...args: unknown[]) => Promise<unknown>;
      };
    };
    const occupancy = internal.occupancyService;
    const originalCollect = occupancy.collect.bind(occupancy);
    const originalCreateWatch = occupancy.createWatch.bind(occupancy);
    let collectCalls = 0;
    let watchCalls = 0;
    occupancy.collect = async (...args: unknown[]) => {
      collectCalls += 1;
      return originalCollect(...args);
    };
    occupancy.createWatch = async (...args: unknown[]) => {
      watchCalls += 1;
      await writeFile(
        path.join(f.directory, `r4-unstable-extra-${watchCalls}.tmp`),
        "x",
      );
      return originalCreateWatch(...args);
    };

    await f.services.storageCleanup.executeBatchNow(batch!.id);
    await idle(f);
    await waitBatchCompleted(f, batch!.id);

    expect(collectCalls).toBe(3);
    expect(watchCalls).toBe(3);
    expect(f.trash.moved).toEqual([]);
    expect(await readFile(a.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    const result = snapshot.results.find((item) => item.recordingId === a.id);
    expect(result).toMatchObject({ status: "not_moved", movedFiles: 0 });
    expect(result?.reason).toBe(
      "文件状态持续变化，无法获得一致的占用核对结果，已停止本轮清理，录像均已保留",
    );
  });

  it("目录快照建立失败时有限重试后停止并保留录像", async () => {
    const f = await fixture();
    const a = await f.makeRecording(
      "r4-nullwatch-a.flv",
      2,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T02:00:00.000Z",
    );
    await f.makeRecording(
      "r4-nullwatch-b.flv",
      2,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await f.services.storageCleanup.setEnabled(true);
    await confirmGlobalLimit(f.services.storageCleanup, 3 * MB);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId)).toEqual([a.id]);

    const internal = f.services.storageCleanup as unknown as {
      occupancyService: {
        collect: (...args: unknown[]) => Promise<unknown>;
        createWatch: (...args: unknown[]) => Promise<unknown>;
      };
    };
    const occupancy = internal.occupancyService;
    const originalCollect = occupancy.collect.bind(occupancy);
    let collectCalls = 0;
    occupancy.collect = async (...args: unknown[]) => {
      collectCalls += 1;
      return originalCollect(...args);
    };
    occupancy.createWatch = async () => null;

    await f.services.storageCleanup.executeBatchNow(batch!.id);
    await idle(f);
    await waitBatchCompleted(f, batch!.id);

    expect(collectCalls).toBe(3);
    expect(f.trash.moved).toEqual([]);
    expect(await readFile(a.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    const result = snapshot.results.find((item) => item.recordingId === a.id);
    expect(result).toMatchObject({ status: "not_moved", movedFiles: 0 });
    expect(result?.reason).toContain("无法获得一致的占用核对结果");
  });
});

describe("P0-3 执行阶段按重算后的有序候选顺序移动", () => {
  it("直播间恢复正常后先移走最早的B再移走A，最终占用归零", async () => {
    const f = await fixture();
    const room2 = f.services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/3333",
      displayName: "直播间二",
    });
    const a = await f.makeRecording(
      "r4-order-a.flv",
      8,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T02:00:00.000Z",
    );
    const b = await f.makeRecording(
      "r4-order-b.flv",
      2,
      "2026-08-25T00:00:00.000Z",
      "2026-08-25T01:00:00.000Z",
      { roomId: room2.id, roomName: room2.displayName },
    );
    const c = await f.makeRecording(
      "r4-order-c.flv",
      10,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await confirmRoomLimit(f.services.storageCleanup, f.roomId, 10 * MB);
    await confirmGlobalLimit(f.services.storageCleanup, 7 * MB);
    await f.services.storageCleanup.setEnabled(true);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId).sort()).toEqual(
      [a.id, b.id, c.id].sort(),
    );

    await rm(c.file);
    await f.tickUntilDone(batch!.id);
    await idle(f);

    expect(f.trash.moved.map((item) => item.path)).toEqual([b.file, a.file]);
    expect(await readFile(a.file).catch(() => null)).toBeNull();
    expect(await readFile(b.file).catch(() => null)).toBeNull();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(0);
    expect(snapshot.results.find((item) => item.recordingId === b.id)).toMatchObject({
      status: "trashed",
      movedBytes: 2 * MB,
    });
    expect(snapshot.results.find((item) => item.recordingId === a.id)).toMatchObject({
      status: "trashed",
      movedBytes: 8 * MB,
    });
  });

  it("不会临时加入预告名单之外的更早录像", async () => {
    const f = await fixture();
    const room2 = f.services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/4444",
      displayName: "直播间二",
    });
    const a = await f.makeRecording(
      "r4-preview-a.flv",
      8,
      "2026-08-26T00:00:00.000Z",
      "2026-08-26T02:00:00.000Z",
    );
    const b = await f.makeRecording(
      "r4-preview-b.flv",
      2,
      "2026-08-25T00:00:00.000Z",
      "2026-08-25T01:00:00.000Z",
      { roomId: room2.id, roomName: room2.displayName },
    );
    const c = await f.makeRecording(
      "r4-preview-c.flv",
      10,
      "2026-08-27T00:00:00.000Z",
      "2026-08-27T01:00:00.000Z",
    );
    await confirmRoomLimit(f.services.storageCleanup, f.roomId, 10 * MB);
    await confirmGlobalLimit(f.services.storageCleanup, 7 * MB);
    await f.services.storageCleanup.setEnabled(true);
    const batch = f.services.storageCleanup.batchView();
    expect(batch?.items.map((item) => item.recordingId).sort()).toEqual(
      [a.id, b.id, c.id].sort(),
    );

    const d = await f.makeRecording(
      "r4-preview-d.flv",
      2,
      "2026-08-24T00:00:00.000Z",
      "2026-08-24T01:00:00.000Z",
      { roomId: room2.id, roomName: room2.displayName },
    );
    await rm(c.file);
    await f.tickUntilDone(batch!.id);
    await idle(f);

    expect(f.trash.moved.map((item) => item.path)).toEqual([b.file, a.file]);
    expect(await readFile(d.file)).toBeTruthy();
    const snapshot = await f.services.storageCleanup.snapshot();
    expect(snapshot.occupancy.heldBytes).toBe(2 * MB);
  });
});
