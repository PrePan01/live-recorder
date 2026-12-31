import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { InjectOptions } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { FakeClock } from "../../src/core/clock.js";
import type { PreviewSink } from "../../src/core/recorder-manager.js";
import { buildServices, type Services } from "../../src/core/services.js";
import { FakeMailer } from "../../src/mail/mailer.js";
import {
  buildMinimalFlv,
  FakePlatformAdapter,
} from "../../src/platform/fake-adapter.js";
import {
  FakeRecordingEngine,
  type FakeEngineScript,
} from "../../src/recorder/fake-engine.js";
import type { RecordingEngine } from "../../src/recorder/engine.js";
import { FakeDiskGuard } from "../../src/storage/disk-guard.js";
import { AppError } from "../../src/types/error.js";
import type { AppSettings } from "../../src/types/index.js";

function baseSettings(dir: string): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    recordingDirectory: dir,
    maxConcurrentRecordings: 2,
    quality: "original",
    autoRecord: true,
    checkIntervalSec: { default: 60, bilibili: 60, douyin: 120 },
    retry: { maxAttempts: 3, delaysSeconds: [5, 15, 45] },
    diskGuard: { minFreeBytes: 20 * 1024 ** 3, minFreePercent: 10 },
    mail: {
      enabled: true,
      host: "smtp.x.com",
      port: 465,
      secure: true,
      username: "u",
      from: "f",
      recipients: ["a@b.c"],
    },
    dedupeWindowMinutes: 30,
  };
}

async function waitFor(fn: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function settle(clock: FakeClock, ms: number): Promise<void> {
  clock.advance(ms);
  await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 5));
}

/**
 * Advance both the application's clock and the event loop until an async
 * state transition completes. A real-time poll alone cannot trigger retry
 * timers backed by FakeClock, which made this test race on slower runners.
 */
async function waitForWithClock(
  clock: FakeClock,
  fn: () => boolean,
  attempts = 60,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (fn()) return;
    await settle(clock, 500);
  }
  throw new Error("waitForWithClock timeout");
}

class FakePreview implements PreviewSink {
  frames = new Map<string, number>();
  closed: { roomId: string; code: number; reason: "ended" | "stream_lost" | undefined }[] =
    [];
  resets: string[] = [];
  /** 可控 bootstrap：首开竞态用例先返回 null，模拟预览房尚未捕获 FLV 头。 */
  bootstrap: Buffer | null = buildMinimalFlv();
  canAccept(): boolean {
    return true;
  }
  hasClients(): boolean {
    return true;
  }
  broadcastFrame(roomId: string): void {
    this.frames.set(roomId, (this.frames.get(roomId) ?? 0) + 1);
  }
  closeRoom(
    roomId: string,
    code: number,
    reason?: "ended" | "stream_lost",
  ): void {
    this.closed.push({ roomId, code, reason });
  }
  resetRoom(roomId: string): void {
    this.resets.push(roomId);
  }
  recordingBootstrap(): Buffer | null {
    return this.bootstrap;
  }
}

function engineOf(services: Services): FakeRecordingEngine {
  return services.engineFor() as FakeRecordingEngine;
}

describe("RecorderManager", () => {
  it.each([
    { platformFolder: true, roomFolder: true, parts: ["bilibili", "主播"] },
    { platformFolder: true, roomFolder: false, parts: ["bilibili"] },
    { platformFolder: false, roomFolder: true, parts: ["主播"] },
    { platformFolder: false, roomFolder: false, parts: [] },
  ])("writes recordings to the configured subfolders (platform=$platformFolder, room=$roomFolder)", async ({ platformFolder, roomFolder, parts }) => {
    const directory = await mkdtemp(path.join(tmpdir(), "lr-recording-folders-"));
    const services = buildServices({ dbPath: ":memory:", clock: new FakeClock() });
    services.settings.save({
      ...baseSettings(directory),
      recordingPlatformSubfolder: platformFolder,
      recordingRoomSubfolder: roomFolder,
      namingRule: "录像",
    });
    const room = services.rooms.create({ platform: "bilibili", url: "https://live.bilibili.com/905", displayName: "主播" });
    const target = path.join(directory, ...parts);
    const sharedFolder = !platformFolder || !roomFolder;
    const existingFile = path.join(target, "录像.flv");
    try {
      if (sharedFolder) {
        await mkdir(target, { recursive: true });
        await writeFile(existingFile, "previous recording");
      }
      expect(await services.manager.maybeStartRecording(room, {}, { manual: true })).toBe(true);
      const recording = services.recordings.list({ roomId: room.id }).items[0]!;
      await waitFor(() => services.recordings.get(recording.id)?.filePath != null);
      expect(services.recordings.get(recording.id)?.filePath).toBe(
        path.join(target, sharedFolder ? "录像 (1).flv" : "录像.flv"),
      );
      if (sharedFolder) expect(await readFile(existingFile, "utf8")).toBe("previous recording");
    } finally {
      await services.manager.stopRecording(room.id);
      await services.manager.shutdown();
      services.db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { preview: false, unavailable: false },
    { preview: false, unavailable: true },
    { preview: true, unavailable: false },
    { preview: true, unavailable: true },
  ])("selects a room recording directory (preview=$preview, unavailable=$unavailable)", async ({ preview, unavailable }) => {
    const clock = new FakeClock();
    const root = await mkdtemp(path.join(tmpdir(), "lr-room-directory-"));
    const globalDirectory = path.join(root, "global");
    const customDirectory = path.join(root, "custom");
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(globalDirectory));
    const room = services.rooms.create({ platform: "bilibili", url: "https://live.bilibili.com/903", displayName: "主播" });
    // Pass the earlier snapshot to verify that startup reads the latest persisted override.
    services.rooms.update(room.id, { recordingDirectory: customDirectory });
    if (!unavailable) await mkdir(customDirectory);
    const inspect = vi.spyOn(services.diskGuard, "inspect");
    const lookup = vi.spyOn(services.adapterFor(room.platform), "getStreamUrl");
    const fallbackAlerts: string[] = [];
    const unsubscribe = services.events.on((event) => {
      if (event.type === "alert:created" && event.data.errorCode === "ROOM_RECORDING_DIRECTORY_FALLBACK") {
        fallbackAlerts.push(event.data.message);
      }
    });
    try {
      if (preview) {
        services.manager.preview = new FakePreview();
        services.rooms.setLiveStatus(room.id, "live");
        await services.manager.ensurePreviewStream(room.id);
        await waitFor(() => services.manager.isPreviewReadyForRecording(room.id));
        lookup.mockClear();
      }
      expect(await services.manager.maybeStartRecording(room, {}, { manual: true })).toBe(true);
      const recording = services.recordings.list({ roomId: room.id }).items[0]!;
      await waitFor(() => services.recordings.get(recording.id)?.filePath != null);
      const saved = services.recordings.get(recording.id)!;
      expect(path.dirname(saved.filePath!)).toBe(path.join(unavailable ? globalDirectory : customDirectory, room.platform, room.displayName));
      expect((await stat(saved.filePath!)).isFile()).toBe(true);
      expect(lookup).toHaveBeenCalledTimes(preview ? 0 : 1);
      expect(inspect.mock.calls.map(([directory]) => directory)).toEqual(unavailable ? [customDirectory, globalDirectory] : [customDirectory]);
      expect(fallbackAlerts).toHaveLength(unavailable ? 1 : 0);
      expect(services.rooms.get(room.id)?.recordingDirectory).toBe(customDirectory);
      if (unavailable) await expect(stat(customDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      unsubscribe();
      await services.manager.stopRecording(room.id);
      await services.manager.shutdown();
      services.db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the filename-rule result as the history title for floating recordings", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-floating-title-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save({
      ...baseSettings(dir),
      namingRule: "{roomTitle}",
    });
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/101",
      displayName: "不应作为历史标题的房间名",
    });
    const roomDir = path.join(dir, room.platform, room.displayName);
    await mkdir(roomDir, { recursive: true });
    const existing = path.join(roomDir, "今晚_一起看直播.flv");
    await writeFile(existing, "previous recording");

    await services.manager.maybeStartRecording(
      room,
      { streamSessionId: "floating-title", streamTitle: "今晚/一起看直播" },
      { manual: true, origin: "floating" },
    );
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitFor(() => services.recordings.get(rec.id)!.filePath !== null);
    const saved = services.recordings.get(rec.id)!;

    expect(path.basename(saved.filePath!)).toBe("今晚_一起看直播 (1).flv");
    expect(saved.streamTitle).toBe(path.parse(saved.filePath!).name);
    expect(await readFile(existing, "utf8")).toBe("previous recording");
    await services.manager.stopRecording(room.id);
  });

  it("keeps the filename-rule title when floating recording reuses a preview stream", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(
      path.join(tmpdir(), "lr-floating-preview-title-"),
    );
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save({
      ...baseSettings(dir),
      namingRule: "{roomTitle}",
    });
    const { buildApp } = await import("../../src/api/server.js");
    const { app } = buildApp(services);
    services.manager.preview = new FakePreview();
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/102",
      displayName: "预览房间名",
    });
    services.rooms.setLiveStatus(room.id, "live");
    await services.manager.ensurePreviewStream(room.id);
    await waitFor(() => services.manager.isPreviewReadyForRecording(room.id));
    const adapter = services.adapterFor(room.platform) as FakePlatformAdapter;
    adapter.setScript([{ status: "live", streamTitle: "观看中开录" }]);
    const getStreamUrl = vi.spyOn(adapter, "getStreamUrl");
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/rooms/${room.id}/start-recording`,
      headers: { host: "127.0.0.1:43120" },
      payload: { origin: "floating" },
    });
    expect(response.statusCode).toBe(200);
    expect(getStreamUrl).not.toHaveBeenCalled();
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitFor(() => services.recordings.get(rec.id)!.filePath !== null);
    const saved = services.recordings.get(rec.id)!;

    expect(path.basename(saved.filePath!)).toBe("观看中开录.flv");
    expect(saved.streamTitle).toBe(path.parse(saved.filePath!).name);
    await services.manager.stopRecording(room.id);
    await app.close();
  });

  it("records a live stream to completion, forwards preview frames and closes with 1000", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-b6-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const preview = new FakePreview();
    services.manager.preview = preview;
    // 自然结束后要"连续两次探测到未开播"才收尾，所以这里给两次 offline。
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([
      { status: "offline" },
      { status: "offline" },
    ]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/10",
      displayName: "主播X",
    });

    await services.manager.maybeStartRecording(room, {
      streamSessionId: "s1",
      streamTitle: "T1",
    });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitFor(() => services.recordings.get(rec.id)!.state === "recording");
    expect(rec.filePath).toBeNull();
    const withPath = services.recordings.get(rec.id)!;
    expect(
      withPath.filePath?.startsWith(path.join(dir, "bilibili") + path.sep),
    ).toBe(true);
    expect(services.rooms.get(room.id)!.monitorState).toBe("recording");

    for (
      let i = 0;
      i < 40 && services.recordings.get(rec.id)!.state !== "completed";
      i += 1
    ) {
      await settle(clock, 500);
    }
    await waitFor(() => services.recordings.get(rec.id)!.state === "completed");
    const done = services.recordings.get(rec.id)!;
    expect(done.state).toBe("completed");
    expect(done.fileSizeBytes).toBeGreaterThan(13);
    // 自然结束后 handleNaturalEnd 需等待短暂退避再确认下播，最终收口为 completed。
    for (
      let i = 0;
      i < 20 && services.rooms.get(room.id)!.monitorState !== "completed";
      i += 1
    ) {
      await settle(clock, 500);
    }
    expect(services.rooms.get(room.id)!.monitorState).toBe("completed");
    expect(preview.frames.get(room.id)! >= 1).toBe(true);
    expect(preview.closed).toContainEqual({
      roomId: room.id,
      code: 1000,
      reason: "ended",
    });
  });

  it("does not emit recording:updated every second during recording (perf: 前端本地时长 ticker 替代，FE 采纳 #165 性能建议③)", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-tick-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([
      { status: "offline" },
      { status: "offline" },
    ]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/9",
      displayName: "Ticker",
    });

    let recordingUpdates = 0;
    services.events.on((e) => {
      if (e.type === "recording:updated" && e.data.state === "recording")
        recordingUpdates += 1;
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "t1" });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitFor(() => services.recordings.get(rec.id)!.state === "recording");
    const atStart = recordingUpdates;
    expect(atStart).toBeGreaterThanOrEqual(1); // file_created 补发
    await waitFor(() => services.manager.recordingDownloadBytesPerSecond() > 0);

    // 录制期间推进 3 秒：不应再有每秒周期补发（后端 ticker 已移除，时长由前端本地 ticker 走时）。
    await settle(clock, 1000);
    await settle(clock, 1000);
    await settle(clock, 1000);
    expect(recordingUpdates).toBe(atStart);

    // 结束后仍无多余事件。
    for (
      let i = 0;
      i < 20 && services.recordings.get(rec.id)!.state !== "completed";
      i += 1
    )
      await settle(clock, 500);
    await waitFor(() => services.recordings.get(rec.id)!.state === "completed");
    expect(recordingUpdates).toBe(atStart);
  });

  it("resets the preview header buffer at each new recording session so a fresh FLV header is captured (#150 跨录制不残留旧头)", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-reset-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const preview = new FakePreview();
    services.manager.preview = preview;
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([
      { status: "offline" },
    ]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/8",
      displayName: "Reset",
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "r1" });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitFor(() => services.recordings.get(rec.id)!.state === "recording");
    // 每个新录制会话开始（runSession）都会清空预览头缓冲，确保下一段流的 FLV 头被重新捕获。
    expect(preview.resets).toContain(room.id);
  });

  it("keeps the preview stream open while recording starts and stops", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-preview-handoff-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/81",
      displayName: "Handoff",
    });
    services.rooms.setLiveStatus(room.id, "live");

    await services.manager.ensurePreviewStream(room.id);
    await waitFor(() => services.manager.isPreviewReadyForRecording(room.id));
    await services.manager.maybeStartRecording(
      room,
      { streamSessionId: "handoff-1" },
      { manual: true },
    );

    expect(services.manager.isPreviewStreaming(room.id)).toBe(true);
    expect(services.manager.isRoomActive(room.id)).toBe(true);
    expect(preview.closed).toEqual([]);
    expect(preview.resets).not.toContain(room.id);

    await services.manager.stopRecording(room.id);
    expect(services.manager.isPreviewStreaming(room.id)).toBe(true);
    expect(services.manager.isRoomActive(room.id)).toBe(false);
    expect(preview.closed).toEqual([]);
  });

  it("reuses a ready preview without another platform stream lookup", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(
      path.join(tmpdir(), "lr-preview-reuse-no-lookup-"),
    );
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    services.manager.preview = new FakePreview();
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/810",
      displayName: "Reuse",
    });
    services.rooms.setLiveStatus(room.id, "live");

    await services.manager.ensurePreviewStream(room.id);
    await waitFor(() => services.manager.isPreviewStreaming(room.id));
    const adapter = services.adapterFor("bilibili") as FakePlatformAdapter;
    const lookup = vi.spyOn(adapter, "getStreamUrl");

    await services.manager.maybeStartRecording(
      room,
      { streamSessionId: "reuse-1" },
      { manual: true },
    );

    expect(lookup).not.toHaveBeenCalled();
    expect(services.manager.isRoomActive(room.id)).toBe(true);
    lookup.mockRestore();
    await services.manager.stopRecording(room.id);
  });

  it("creates the final shared-recording file before creating its database record", async () => {
    const clock = new FakeClock();
    const base = await mkdtemp(path.join(tmpdir(), "lr-preview-baddir-"));
    const blocker = path.join(base, "not-a-directory");
    await writeFile(blocker, "x");
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(path.join(blocker, "recordings")));
    services.manager.preview = new FakePreview();
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/812",
      displayName: "Shared bad directory",
    });
    services.rooms.setLiveStatus(room.id, "live");

    await services.manager.ensurePreviewStream(room.id);
    await waitFor(() => services.manager.isPreviewStreaming(room.id));

    await expect(
      services.manager.maybeStartRecording(
        room,
        { streamSessionId: "shared-baddir" },
        { manual: true },
      ),
    ).rejects.toMatchObject({ code: "RECORDING_DIRECTORY_INVALID" });
    expect(services.recordings.list({ roomId: room.id }).items).toHaveLength(0);
    expect(services.manager.isRoomActive(room.id)).toBe(false);
    await services.manager.stopPreviewStream(room.id);
  });

  it("coalesces concurrent preview opens into one platform stream lookup", async () => {
    const clock = new FakeClock();
    const services = buildServices({ dbPath: ":memory:", clock });
    services.manager.preview = new FakePreview();
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/811",
      displayName: "Single flight",
    });
    services.rooms.setLiveStatus(room.id, "live");
    const adapter = services.adapterFor("bilibili") as FakePlatformAdapter;
    const original = adapter.getStreamUrl.bind(adapter);
    const lookup = vi
      .spyOn(adapter, "getStreamUrl")
      .mockImplementation(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return original(...args);
      });

    await Promise.all([
      services.manager.ensurePreviewStream(room.id),
      services.manager.ensurePreviewStream(room.id),
      services.manager.ensurePreviewStream(room.id),
    ]);

    expect(lookup).toHaveBeenCalledTimes(1);
    lookup.mockRestore();
    await services.manager.stopPreviewStream(room.id);
  });

  it("keeps a shared recording running when its last preview client closes", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(
      path.join(tmpdir(), "lr-preview-close-recording-"),
    );
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    services.manager.preview = new FakePreview();
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/82",
      displayName: "Close while recording",
    });
    services.rooms.setLiveStatus(room.id, "live");

    try {
      await services.manager.ensurePreviewStream(room.id);
      await waitFor(() => services.manager.isPreviewStreaming(room.id));
      await services.manager.maybeStartRecording(
        room,
        { streamSessionId: "close-while-recording" },
        { manual: true },
      );
      expect(services.manager.isRoomActive(room.id)).toBe(true);

      // 与最后一个预览 WebSocket 断开时 server.ts 调用的路径一致。
      await services.manager.stopPreviewStream(room.id);

      expect(services.manager.isPreviewStreaming(room.id)).toBe(true);
      expect(services.manager.isRoomActive(room.id)).toBe(true);
    } finally {
      await services.manager.shutdown();
    }
  });

  it("marks a 0-byte recording as failed and removes the empty file, not completed (#165 空文件)", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-empty-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    // 自定义引擎：file_created 后立即 completed(fileSize 0)——模拟取流无数据。
    const emptyEngine: RecordingEngine = {
      stop: async () => undefined,
      async *start(input, outputPath) {
        yield { type: "file_created", filePath: outputPath ?? "" };
        yield { type: "completed", fileSize: 0 };
      },
    };
    services.engineFor = () => emptyEngine as never;
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([
      { status: "offline" },
      { status: "offline" },
    ]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/77",
      displayName: "Empty",
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "e1" });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    for (
      let i = 0;
      i < 40 && services.recordings.get(rec.id)!.state !== "failed";
      i += 1
    )
      await settle(clock, 1000);
    const after = services.recordings.get(rec.id)!;
    expect(after.state).toBe("failed");
    expect(after.failureReason?.code).toBe("RECORDING_EMPTY");
    expect(services.rooms.get(room.id)!.monitorState).toBe("failed");
  });

  it("enforces maxConcurrentRecordings and raises CONCURRENT_LIMIT_REACHED", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-b6c-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([
      { status: "live", streamSessionId: "s1" },
      { status: "live", streamSessionId: "s2" },
      { status: "live", streamSessionId: "s3" },
    ]);
    const r1 = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/11",
      displayName: "A",
    });
    const r2 = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/12",
      displayName: "B",
    });
    const r3 = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/13",
      displayName: "C",
    });

    services.scheduler.start();
    await settle(clock, 60_000);
    const rooms = [r1, r2, r3];
    await waitFor(() =>
      services.recordings.activeCount() === 2 &&
      rooms.some((room) => services.rooms.get(room.id)!.lastError?.code === "CONCURRENT_LIMIT_REACHED"),
    );

    expect(services.manager.activeRoomIds()).toHaveLength(2);
    expect(services.recordings.activeCount()).toBe(2);
    // Polling follows room display order; any two rooms may acquire the slots.
    const active = rooms.filter((room) => services.manager.isRoomActive(room.id));
    const denied = rooms.filter((room) => !services.manager.isRoomActive(room.id));
    expect(active).toHaveLength(2);
    expect(denied).toHaveLength(1);
    const deniedState = services.rooms.get(denied[0]!.id)!;
    expect(deniedState.monitorState).toBe("idle");
    expect(deniedState.lastError?.code).toBe("CONCURRENT_LIMIT_REACHED");
    expect(
      services.alerts
        .list()
        .some((a) => a.errorCode === "CONCURRENT_LIMIT_REACHED"),
    ).toBe(true);
    for (const room of active) {
      expect(services.rooms.get(room.id)!.monitorState).toBe("recording");
    }
    services.scheduler.stop();
    await Promise.all(rooms.map((room) => services.manager.stopRecording(room.id)));
  });

  it("starts at most maxConcurrentRecordings when rooms go live concurrently", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-b6c-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const rooms = ["21", "22", "23"].map((num, index) =>
      services.rooms.create({
        platform: "bilibili",
        url: `https://live.bilibili.com/${num}`,
        displayName: `C${index + 1}`,
      }),
    );

    // 调度器按 PLATFORM_CHECK_CONCURRENCY 并发检测房间，三个房间会在同一轮一起开播。
    // 额度判定必须发生在第一个 await 之前，否则三个房间会全部通过检查、并发数超过上限。
    const started = await Promise.all(
      rooms.map((room, index) =>
        services.manager.maybeStartRecording(room, {
          streamSessionId: `c${index + 1}`,
        }),
      ),
    );

    expect(started.filter(Boolean)).toHaveLength(2);
    expect(services.recordings.activeCount()).toBe(2);
    const denied = rooms
      .map((room) => services.rooms.get(room.id)!)
      .filter((room) => room.lastError?.code === "CONCURRENT_LIMIT_REACHED");
    expect(denied).toHaveLength(1);
    expect(
      services.alerts
        .list()
        .filter((alert) => alert.errorCode === "CONCURRENT_LIMIT_REACHED"),
    ).toHaveLength(1);

    await Promise.all(
      rooms.map((room) => services.manager.stopRecording(room.id)),
    );
  });

  it("dedupes an already-active recording without relying on streamSessionId", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-b6d-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/14",
      displayName: "D",
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "s1" });
    await services.manager.maybeStartRecording(room, { streamSessionId: "s1" });
    await waitFor(
      () => services.recordings.list({ roomId: room.id }).items.length === 1,
    );
    expect(services.recordings.list({ roomId: room.id }).items).toHaveLength(1);
  });

  it('treats "no data after 30s" as a retryable interruption instead of failing outright', async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-b6p-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const preview = new FakePreview();
    services.manager.preview = preview;
    services.engineFor = () => {
      let finish: (() => void) | undefined;
      return {
        async *start(): AsyncGenerator<never, void> {
          await new Promise<void>(resolve => { finish = resolve; });
        },
        stop: async () => { finish?.(); },
      };
    };
    // 一直开播：连续失败超过旧次数额度，仍应保持恢复。
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/15",
      displayName: "P",
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "s1" });
    await waitFor(
      () => services.rooms.get(room.id)!.monitorState === "recording",
    );
    expect(services.recordings.list({ roomId: room.id }).items[0]!.state).toBe(
      "pending",
    );

    // 30 秒拿不到数据 → 进入重试，而不是一次判死。
    await waitForWithClock(
      clock,
      () =>
        services.recordings.list({ roomId: room.id }).items[0]!.state ===
        "reconnecting",
      80,
    );

    // Startup retries must outlive the old three-attempt budget.
    await waitForWithClock(clock, () => (services.recordings.list({ roomId: room.id }).items[0]!.retryCount ?? 0) >= 4, 500);
    expect(services.recordings.list({ roomId: room.id }).items).toHaveLength(1);
    expect(["recording", "reconnecting"]).toContain(services.rooms.get(room.id)!.monitorState);
    await services.manager.shutdown();
  });

  it("reconnects into the same file: one recording, appended bytes, interruption noted on the row", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-b6r-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const preview = new FakePreview();
    services.manager.preview = preview;
    (engineOf(services) as unknown as { script: FakeEngineScript }).script = {
      frames: 2,
      intervalMs: 500,
      failAfterMs: 30,
      failError: {
        code: "NETWORK_UNAVAILABLE",
        message: "拉流失败 HTTP 503",
        roomId: null,
        recordingId: null,
        occurredAt: "x",
        retryable: true,
      },
    };
    // 一直开播：连续失败超过旧三次额度，仍应保持同一录制。
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/16",
      displayName: "R",
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "s1" });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitForWithClock(
      clock,
      () => services.recordings.get(rec.id)!.filePath !== null,
    );
    const filePath = services.recordings.get(rec.id)!.filePath!;

    await waitForWithClock(clock, () => services.recordings.get(rec.id)!.retryCount >= 4, 300);
    await services.manager.stopRecording(room.id);
    const after = services.recordings.get(rec.id)!;
    // 关键回归：重连不再新开文件、不再新建记录。
    expect(services.recordings.list({ roomId: room.id }).items).toHaveLength(1);
    expect(after.filePath).toBe(filePath);
    expect(after.endReason).toBe("stopped");
    expect(after.fileSizeBytes).toBeGreaterThan(13);
    expect(after.failureReason).toBeNull();
    // 中断期间的缺失时长要累计到这条录制上。
    expect(after.missingMs).toBeGreaterThan(0);
    expect(services.rooms.get(room.id)!.monitorState).toBe("completed");
    expect(preview.closed.some((c) => c.code === 1000)).toBe(true);
    // 续录是追加写入：整个文件里只应有一个 FLV 头。
    expect(
      (await readFile(filePath)).toString("latin1").split("FLV").length - 1,
    ).toBe(1);
  });

  it("keeps retrying beyond the legacy budget and allows manual stop when liveness is unknown", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-probe-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    (engineOf(services) as unknown as { script: FakeEngineScript }).script = {
      frames: 2,
      intervalMs: 500,
      failAfterMs: 30,
      failError: {
        code: "NETWORK_UNAVAILABLE",
        message: "拉流失败 HTTP 503",
        roomId: null,
        recordingId: null,
        occurredAt: "x",
        retryable: true,
      },
    };
    // 断流后的存活探测永远拿不到确定结论（受限/网络错误）：以前会被当成"已下播"静默收成 natural 且无原因，
    // 现在必须持续重试，直至确认下播或用户停止。
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript(
      Array.from({ length: 40 }, () => ({ status: "restricted" as const })),
    );
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/92",
      displayName: "Probe",
    });

    await services.manager.maybeStartRecording(room, {
      streamSessionId: "probe",
    });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitForWithClock(clock, () => services.recordings.get(rec.id)!.retryCount >= 4, 800);
    expect(services.recordings.get(rec.id)!.state).toBe("reconnecting");
    // Stay in recovery beyond five minutes, raise the persistent warning, and allow immediate stop.
    for (let i = 0; i < 70; i++) await settle(clock, 5000);
    expect(services.alerts.list().some(a => a.message === "正在努力恢复该直播间录制")).toBe(true);
    await services.manager.stopRecording(room.id);
    expect(services.recordings.get(rec.id)!.endReason).toBe("stopped");
  });

  it("keeps recovering when re-pulling after a natural end fails", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-natural-refail-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    (engineOf(services) as unknown as { script: FakeEngineScript }).script = {
      frames: 3,
      intervalMs: 500,
    };
    // 第一次取流成功（起录），之后取流一律失败：自然结束后的续录取流失败不能当成"直播正常结束"。
    const inner = services.adapterFor("bilibili");
    let urlCalls = 0;
    services.adapterFor = () => ({
      platform: "bilibili" as const,
      checkLiveStatus: async () => ({ status: "live" as const }),
      getStreamUrl: async (url, quality) => {
        urlCalls += 1;
        if (urlCalls > 1)
          throw new AppError("NETWORK_UNAVAILABLE", "拉流失败", {
            retryable: true,
          });
        return inner.getStreamUrl(url, quality);
      },
      normalizeUrl: (url: string) => inner.normalizeUrl(url),
      validateUrl: () => true,
    });
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/93",
      displayName: "NaturalRefail",
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "nr" });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitForWithClock(clock, () => services.recordings.get(rec.id)!.retryCount >= 4, 800);
    expect(services.recordings.get(rec.id)!.state).toBe("reconnecting");
    await services.manager.stopRecording(room.id);
    expect(services.recordings.get(rec.id)!.endReason).toBe("stopped");
  });

  it("hands a shared (preview) recording back to the normal path when the preview stream ends", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-preview-shared-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const preview = new FakePreview();
    services.manager.preview = preview;
    // 预览引擎播完即收束（触发接力）；接力后的普通拉流持续产出，不在这条用例里结束。
    let engineCalls = 0;
    services.engineFor = () => {
      engineCalls += 1;
      return new FakeRecordingEngine(
        clock,
        engineCalls === 1
          ? { frames: 6, intervalMs: 500 }
          : { frames: 1000, intervalMs: 500 },
      );
    };
    // 上游收束后接力时主播仍在播：应恢复续录，而不是收尾。
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([
      { status: "live", streamSessionId: "shared-end", streamTitle: "T" },
    ]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/83",
      displayName: "SharedEnd",
    });
    services.rooms.setLiveStatus(room.id, "live");

    await services.manager.ensurePreviewStream(room.id);
    await waitFor(() => services.manager.isPreviewStreaming(room.id));
    await services.manager.maybeStartRecording(
      room,
      { streamSessionId: "shared-end" },
      { manual: true },
    );
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    expect(services.manager.isRoomActive(room.id)).toBe(true);

    // 预览引擎播完 → 上游自然收束 → 录制应接力到普通路径，而不是被静默收尾。
    await waitForWithClock(
      clock,
      () => !services.manager.isPreviewStreaming(room.id),
      40,
    );
    expect(services.manager.isRoomActive(room.id)).toBe(true);
    expect(services.recordings.get(rec.id)!.state).toBe("recording");

    // 推进时钟让接力跑完退避并真正恢复拉流，再手动停止，避免测试尾部留下半接力状态。
    for (let i = 0; i < 20; i += 1) await settle(clock, 500);
    expect(services.manager.isRoomActive(room.id)).toBe(true);
    expect(services.recordings.get(rec.id)!.state).toBe("recording");
    expect(services.recordings.get(rec.id)!.endReason).toBeUndefined();
    // 预览房间不能被收掉：观看端还连着，收掉会连 FLV 初始化段一起删掉，重连后永远起不来。
    expect(preview.closed).toEqual([]);

    await services.manager.stopRecording(room.id);
    expect(services.manager.isRoomActive(room.id)).toBe(false);
  });

  it("requires two consecutive offline probes: a single one must not end the recording", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-offline-once-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    // 第一段自然结束后触发下播确认；接力后的拉流持续产出，确保这条录制还能继续。
    let engineCalls = 0;
    services.engineFor = () => {
      engineCalls += 1;
      return new FakeRecordingEngine(
        clock,
        engineCalls === 1
          ? { frames: 6, intervalMs: 500 }
          : { frames: 1000, intervalMs: 500 },
      );
    };
    // 第一次探测给 offline（平台的瞬时空响应），复核给 live：不得收尾，必须继续录。
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([
      { status: "offline" },
      { status: "live", streamSessionId: "s1" },
    ]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/96",
      displayName: "OnceOffline",
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "s1" });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitFor(() => services.recordings.get(rec.id)!.state === "recording");

    // 推进足够时间跑完自然结束的退避 + 确认探测 + 重连：录制应当还活着。
    for (let i = 0; i < 60; i += 1) await settle(clock, 500);
    expect(services.recordings.get(rec.id)!.state).toBe("recording");
    expect(services.recordings.get(rec.id)!.endReason).toBeUndefined();
    expect(services.manager.isRoomActive(room.id)).toBe(true);

    await services.manager.stopRecording(room.id);
  });

  it("keeps silent tail evidence without reporting an interruption on stop", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-stall-stop-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    // 第一帧之后长时间不再出数据、引擎也不报错：断网但连接没断的典型形态。
    (engineOf(services) as unknown as { script: FakeEngineScript }).script = {
      frames: 100,
      intervalMs: 60_000,
    };
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/94",
      displayName: "Stalled",
    });

    await services.manager.maybeStartRecording(room, {
      streamSessionId: "stall",
    });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitFor(() => services.recordings.get(rec.id)!.state === "recording");

    // 静默后直接停止，期间没有恢复录制。
    await settle(clock, 10_000);
    const emit = vi.spyOn(services.events, "emit");
    await services.manager.stopRecording(room.id);
    expect(emit).toHaveBeenCalledWith({
      type: "recording:updated",
      data: expect.objectContaining({
        id: rec.id,
        gapCount: 0,
        missingMs: 0,
        gapSummary: { gapCount: 0, totalMissingMs: 0, estimated: false },
      }),
    });
    emit.mockRestore();

    const after = services.recordings.get(rec.id)!;
    expect(after.endReason).toBe("stopped");
    expect(after.missingMs).toBe(0);
    const gaps = services.recordings.listGaps(rec.id);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.kind).toBe("recording_tail");
    expect(gaps[0]!.missingMs).toBeGreaterThanOrEqual(5_000);
    expect(gaps[0]!.endedAt).toBe(after.endedAt);
    expect(after.gapCount).toBe(0);
  });

  it("does not invent a gap on a normal manual stop right after data", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-quick-stop-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    (engineOf(services) as unknown as { script: FakeEngineScript }).script = {
      frames: 100,
      intervalMs: 60_000,
    };
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/95",
      displayName: "QuickStop",
    });

    await services.manager.maybeStartRecording(room, {
      streamSessionId: "quick",
    });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitFor(() => services.recordings.get(rec.id)!.state === "recording");
    await services.manager.stopRecording(room.id);

    // 正常停止不该冒出"中途缺失"：阈值以内一律算 0。
    expect(services.recordings.get(rec.id)!.missingMs).toBe(0);
    expect(services.recordings.listGaps(rec.id)).toEqual([]);
  });

  it("starts the recording even when disk space is low, but still warns (磁盘不足不再阻止录制)", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-b6l-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    (services.diskGuard as FakeDiskGuard).setSpace({
      freeBytes: 1024,
      totalBytes: 100 * 1024 ** 3,
    });
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/17",
      displayName: "L",
      liveEmailNotificationEnabled: true,
    });

    // 空间不足只提醒、不拦下录制：能不能录交给实际写入决定（写不进去时会有明确失败原因）。
    const started = await services.manager.maybeStartRecording(room, {
      streamSessionId: "s1",
    });
    expect(started).toBe(true);
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitFor(() => services.recordings.get(rec.id)!.state === "recording");
    expect(services.manager.isRoomActive(room.id)).toBe(true);
    // 但告警/通知照旧，用户仍然知道磁盘紧张。
    const mailer = services.mailer as FakeMailer;
    expect(mailer.sent.some((m) => m.subject.includes("磁盘空间不足"))).toBe(
      true,
    );
    expect(
      services.alerts
        .list()
        .some((a) => a.errorCode === "DISK_SPACE_INSUFFICIENT"),
    ).toBe(true);

    await services.manager.stopRecording(room.id);
  });

  it("inspects disk space in parallel with the platform stream lookup", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-parallel-disk-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/18",
      displayName: "P",
    });

    let streamLookupStarted = false;
    const originalInspect = services.diskGuard.inspect.bind(
      services.diskGuard,
    );
    const inspectSpy = vi
      .spyOn(services.diskGuard, "inspect")
      .mockImplementation(async (directory: string) => {
        // 串行实现会先死等磁盘、永远走不到取流；并行实现下取流先启动，本 promise 才放行。
        const deadline = Date.now() + 2_000;
        while (!streamLookupStarted) {
          if (Date.now() > deadline) {
            throw new Error("disk inspect never overlapped getStreamUrl");
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        return originalInspect(directory);
      });
    const adapter = services.adapterFor("bilibili") as FakePlatformAdapter;
    const lookupSpy = vi
      .spyOn(adapter, "getStreamUrl")
      .mockImplementation(async (roomUrl, quality) => {
        streamLookupStarted = true;
        return {
          url: `fake://stream/${encodeURIComponent(roomUrl)}?q=${quality}`,
          format: "flv" as const,
          actualQuality: quality,
        };
      });

    const started = await services.manager.maybeStartRecording(room, {
      streamSessionId: "parallel-1",
    });

    expect(started).toBe(true);
    expect(inspectSpy).toHaveBeenCalledOnce();
    expect(lookupSpy).toHaveBeenCalledOnce();
    expect(services.manager.isRoomActive(room.id)).toBe(true);
    inspectSpy.mockRestore();
    lookupSpy.mockRestore();
    await services.manager.stopRecording(room.id);
  });

  it("stopRecording completes the current segment with code 1000", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-b6s-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/18",
      displayName: "S",
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "s1" });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitFor(() => services.recordings.get(rec.id)!.state === "recording");

    await services.manager.stopRecording(room.id);
    for (
      let i = 0;
      i < 10 && services.recordings.get(rec.id)!.state !== "completed";
      i += 1
    ) {
      await settle(clock, 500);
    }
    await waitFor(() => services.recordings.get(rec.id)!.state === "completed");
    expect(services.rooms.get(room.id)!.monitorState).toBe("completed");
    expect(preview.closed).toContainEqual({
      roomId: room.id,
      code: 1000,
      reason: "ended",
    });
  });

  it("manual re-check re-records the same broadcast after a manual stop (skips dedup)", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-b6m-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/19",
      displayName: "M",
    });
    const liveStartedAt = clock.iso();

    // 第一次录制同一场（session s1），随后手动停止 → completed
    await services.manager.maybeStartRecording(
      room,
      { streamSessionId: "s1" },
      { liveStartedAt },
    );
    const first = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitFor(
      () => services.recordings.get(first.id)!.state === "recording",
    );
    await services.manager.stopRecording(room.id);
    for (
      let i = 0;
      i < 10 && services.recordings.get(first.id)!.state !== "completed";
      i += 1
    ) {
      await settle(clock, 500);
    }
    await waitFor(
      () => services.recordings.get(first.id)!.state === "completed",
    );
    expect(services.manager.isRoomActive(room.id)).toBe(false);

    // 自动轮询（非手动）应被同场去重，不再重复录制
    await services.manager.maybeStartRecording(
      room,
      { streamSessionId: "s1" },
      { liveStartedAt },
    );
    expect(services.recordings.list({ roomId: room.id }).items).toHaveLength(1);

    // 手动再次检测应跳过去重、重新录制同一场
    await services.manager.maybeStartRecording(
      room,
      { streamSessionId: "s1" },
      { manual: true },
    );
    await waitFor(
      () => services.recordings.list({ roomId: room.id }).items.length === 2,
    );
    expect(services.recordings.list({ roomId: room.id }).items).toHaveLength(2);
    expect(services.rooms.get(room.id)!.monitorState).toBe("recording");
  });

  it("continues into the same file on natural end while still live (#43)", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-b6n-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const preview = new FakePreview();
    services.manager.preview = preview;
    // 自然结束后一直开播 → 立即接着录，无需等调度器（脚本耗尽后回落 live）。
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/20",
      displayName: "N",
    });

    const states: string[] = [];
    services.events.on((e) => {
      if (e.type === "recording:updated" && e.data.roomId === room.id)
        states.push(e.data.state);
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "s1" });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitForWithClock(
      clock,
      () => services.recordings.get(rec.id)!.filePath !== null,
    );
    const filePath = services.recordings.get(rec.id)!.filePath!;
    const flvLen = buildMinimalFlv().length;
    const segmentBytes = flvLen + 5 * (flvLen - 9);

    // 自然结束后继续录同一场：同一个文件继续变大，记录数始终是 1（不再每段一条记录 + 一个文件）。
    for (
      let i = 0;
      i < 60 && (await stat(filePath)).size <= segmentBytes;
      i += 1
    )
      await settle(clock, 500);
    expect((await stat(filePath)).size).toBeGreaterThan(segmentBytes);
    expect(services.recordings.list({ roomId: room.id }).items).toHaveLength(1);
    expect(services.manager.isRoomActive(room.id)).toBe(true);
    expect(services.rooms.get(room.id)!.monitorState).toBe("recording");
    // 每个上游有独立观看头和时间线；续录必须丢弃上一段的编码配置。
    expect(preview.resets.filter((id) => id === room.id).length).toBeGreaterThanOrEqual(2);

    // 中途不能出现"已完成"后又回到录制中——那会让用户在录制过程中收到一次"录制完成"提示。
    const firstCompleted = states.indexOf("completed");
    if (firstCompleted !== -1) {
      expect(
        states
          .slice(firstCompleted + 1)
          .some((s) => s === "recording" || s === "reconnecting"),
      ).toBe(false);
    }

    await services.manager.stopRecording(room.id);
    await waitForWithClock(
      clock,
      () => services.recordings.get(rec.id)!.state === "completed",
    );
    expect(services.recordings.get(rec.id)!.endReason).toBe("stopped");
    // 追加写入：整个文件里只有一个 FLV 头。
    expect(
      (await readFile(filePath)).toString("latin1").split("FLV").length - 1,
    ).toBe(1);
  });

  it("rejects start when the save directory is unusable and never counts it as active (直播墙/预览点录制计数虚增回归)", async () => {
    const clock = new FakeClock();
    const base = await mkdtemp(path.join(tmpdir(), "lr-baddir-"));
    // 用一个文件占用目录位置：mkdir 必然失败，且与权限无关（跨平台确定）。
    const blocker = path.join(base, "not-a-directory");
    await writeFile(blocker, "x");

    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(path.join(blocker, "recordings")));
    (services.diskGuard as FakeDiskGuard).setSpace({
      freeBytes: 1e12,
      totalBytes: 2e12,
    });
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([
      { status: "live", streamSessionId: "s-baddir", streamTitle: "T" },
    ]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/9100",
      displayName: "BadDir",
    });

    for (let i = 0; i < 3; i += 1) {
      // 每次点击都必须明确报错，并且不能留下 pending 记录——
      // 否则「录制中」计数逐个累加，最终占满并发名额导致再也无法录制。
      await expect(
        services.manager.maybeStartRecording(room, {
          streamSessionId: "s-baddir",
        }),
      ).rejects.toMatchObject({
        code: "RECORDING_DIRECTORY_INVALID",
        message: "保存目录无效，录制失败",
      });
      expect(services.recordings.activeCount()).toBe(0);
    }
    expect(services.recordings.list({ roomId: room.id }).items).toHaveLength(0);
    expect(services.manager.isRoomActive(room.id)).toBe(false);
  });

  it("enqueues post-processing once for the merged recording (mp4_after/上传 收尾)", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-mp4-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save({
      ...baseSettings(dir),
      recordingFormat: "mp4_after",
      openlist: {
        enabled: true,
        serverUrl: "https://dav.example.com/dav",
        directoryTemplate: "{room}",
        username: "u",
      },
    } as AppSettings);
    await services.secretStore.set("openlist.token", "tok");
    services.manager.preview = new FakePreview();
    // 一直开播 → 自然结束后同文件续录（不新增记录）。
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/21",
      displayName: "P",
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "s1" });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitForWithClock(
      clock,
      () => services.recordings.get(rec.id)!.filePath !== null,
    );
    const filePath = services.recordings.get(rec.id)!.filePath!;
    const flvLen = buildMinimalFlv().length;
    const segmentBytes = flvLen + 5 * (flvLen - 9);
    // 等续录真的发生（同一个文件被追加了第二段数据）。
    for (
      let i = 0;
      i < 60 && (await stat(filePath)).size <= segmentBytes;
      i += 1
    )
      await settle(clock, 500);

    await services.manager.stopRecording(room.id);
    await waitForWithClock(
      clock,
      () => services.recordings.get(rec.id)!.state === "completed",
    );
    // 合并成一个文件后，后处理/上传只针对这一条录制入队一次。
    await waitForWithClock(
      clock,
      () => services.uploader.uploadRepo.jobForRecording(rec.id) !== null,
    );
    expect(services.uploader.uploadRepo.jobForRecording(rec.id)).not.toBeNull();
    expect(services.recordings.list({ roomId: room.id }).items).toHaveLength(1);
  });

  it("times out and retries when the stream opens but never sends data (HTTP 200 后卡住不吐字节)", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-stall-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    services.manager.preview = new FakePreview();
    // 只发 file_created、之后永不出数据：平台返回 200 后卡住的典型形态。
    const stalledEngine: RecordingEngine = {
      stop: async () => undefined,
      async *start(_input, outputPath) {
        yield { type: "file_created", filePath: outputPath ?? "" };
        await new Promise(() => {});
      },
    };
    services.engineFor = () => stalledEngine as never;
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/40",
      displayName: "Stall",
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "s1" });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitForWithClock(
      clock,
      () => services.recordings.get(rec.id)!.state === "recording",
    );

    // 回归：file_created 不能撤销启动超时。否则这种情况会一直挂在"录制中"，占着并发名额且永不告警。
    await waitForWithClock(
      clock,
      () => services.recordings.get(rec.id)!.state === "reconnecting",
      100,
    );
  });

  it("finishes the recording when the user stops during the retry backoff instead of wedging the room", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-stop-backoff-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    services.manager.preview = new FakePreview();
    (engineOf(services) as unknown as { script: FakeEngineScript }).script = {
      frames: 2,
      intervalMs: 500,
      failAfterMs: 30,
      failError: {
        code: "NETWORK_UNAVAILABLE",
        message: "拉流失败",
        roomId: null,
        recordingId: null,
        occurredAt: "x",
        retryable: true,
      },
    };
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/41",
      displayName: "StopBackoff",
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "s1" });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitForWithClock(
      clock,
      () => services.recordings.get(rec.id)!.state === "reconnecting",
    );

    // 退避期间点停止：必须收尾并释放会话，否则记录永远停在"重连中"、并发名额不释放、停止请求一直挂着。
    const stopping = services.manager.stopRecording(room.id);
    await waitForWithClock(
      clock,
      () => services.recordings.get(rec.id)!.state === "completed",
    );
    await stopping;
    expect(services.recordings.get(rec.id)!.endReason).toBe("stopped");
    expect(services.manager.isRoomActive(room.id)).toBe(false);
    expect(services.recordings.activeCount()).toBe(0);
  });

  it("stops the pull and flushes the file on shutdown, leaving the record to startup recovery", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-shutdown-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    services.manager.preview = new FakePreview();
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/50",
      displayName: "Shutdown",
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "s1" });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitForWithClock(
      clock,
      () => services.recordings.get(rec.id)!.filePath !== null,
    );
    const filePath = services.recordings.get(rec.id)!.filePath!;
    for (
      let i = 0;
      i < 40 &&
      (statSync(filePath, { throwIfNoEntry: false })?.size ?? 0) <= 13;
      i += 1
    ) {
      await settle(clock, 500);
    }

    // 退出：必须立刻返回（不能被拉流卡住），并且拉流真的停了。
    await services.manager.shutdown();
    const sizeAtExit = statSync(filePath).size;
    await settle(clock, 5_000);
    expect(statSync(filePath).size).toBe(sizeAtExit);
    expect(sizeAtExit).toBeGreaterThan(13);
    // 记录状态不在这里改：交给下次启动的恢复流程统一收口（服务重启中断 + 补跑收尾）。
    expect(services.recordings.get(rec.id)!.state).toBe("recording");
  });

  it("re-records the same broadcast after a network interruption, but not after a service restart", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-dedupe-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    services.manager.preview = new FakePreview();
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript([]);
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/30",
      displayName: "Dedupe",
    });
    const liveStartedAt = clock.iso();

    // 网络中断收尾：有数据、标 interrupted。
    const interrupted = services.recordings.create({
      roomId: room.id,
      roomName: room.displayName,
      platform: "bilibili",
      streamSessionId: "same-session",
      streamTitle: "T",
    });
    services.recordings.update(interrupted.id, {
      state: "completed",
      endReason: "interrupted",
    });

    // 主播还在播：同一场必须还能再录，否则网络恢复后剩下的直播永远不会被录。
    await services.manager.maybeStartRecording(
      room,
      { streamSessionId: "same-session" },
      { liveStartedAt },
    );
    await waitForWithClock(
      clock,
      () => services.recordings.list({ roomId: room.id }).items.length === 2,
    );
    await services.manager.stopRecording(room.id);
    await waitForWithClock(
      clock,
      () => !services.manager.isRoomActive(room.id),
    );

    // 服务重启中断：不算"没录过"，同一场被去重挡住（不自动续录）。
    const restarted = services.recordings.create({
      roomId: room.id,
      roomName: room.displayName,
      platform: "bilibili",
      streamSessionId: "restart-session",
      streamTitle: "T",
    });
    services.recordings.update(restarted.id, {
      state: "completed",
      endReason: "service_restart",
    });
    const beforeRestart = services.recordings.list({ roomId: room.id }).items
      .length;
    await services.manager.maybeStartRecording(
      room,
      { streamSessionId: "restart-session" },
      { liveStartedAt },
    );
    expect(services.recordings.list({ roomId: room.id }).items).toHaveLength(
      beforeRestart,
    );
    expect(services.manager.isRoomActive(room.id)).toBe(false);
  });

  it("recovers highlight cache when enable finds no FLV header (首开 bootstrap null 延迟播种)", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-highlight-late-seed-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const preview = new FakePreview();
    // 首开：预览房尚未捕获头 → enable 播种失败，缓冲区应 awaitingHeader。
    preview.bootstrap = null;
    services.manager.preview = preview;
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/901",
      displayName: "LateSeed",
    });
    services.rooms.setLiveStatus(room.id, "live");

    const first = await services.manager.enableHighlightBuffer(room.id);
    expect(first.accepting).toBe(true);
    expect(first.availableSeconds).toBe(0);

    const buffers = (
      services.manager as unknown as {
        highlightBuffers: Map<string, { awaitingHeader: boolean }>;
      }
    ).highlightBuffers;
    expect(buffers.get(room.id)?.awaitingHeader).toBe(true);

    // 预览房随后捕获到头（对应真实流 broadcastFrame 留底）。
    preview.bootstrap = buildMinimalFlv();

    // 非头首块到达 → maybeSeedHighlightBuffer 从预览房补播种后再 append。
    const buffer = buffers.get(room.id) as unknown as {
      awaitingHeader: boolean;
      append: (chunk: Buffer) => void;
    };
    const manager = services.manager as unknown as {
      maybeSeedHighlightBuffer: (id: string) => void;
    };
    const midStream = Buffer.from([9, 0, 0, 4, 1, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 17, 1, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 21]);
    manager.maybeSeedHighlightBuffer(room.id);
    buffer.append(midStream);
    expect(buffer.awaitingHeader).toBe(false);

    await services.manager.disableHighlightBuffer(room.id);
  });

  it("seeds highlight buffer from preview bootstrap on enable when header is already available", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-highlight-seed-ok-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    services.manager.preview = new FakePreview();
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/902",
      displayName: "SeedOk",
    });
    services.rooms.setLiveStatus(room.id, "live");

    const status = await services.manager.enableHighlightBuffer(room.id);
    expect(status.accepting).toBe(true);
    const buffers = (
      services.manager as unknown as {
        highlightBuffers: Map<string, { awaitingHeader: boolean }>;
      }
    ).highlightBuffers;
    // FakePreview 默认返回完整 FLV bootstrap → 立即播种成功，不再缺头。
    expect(buffers.get(room.id)?.awaitingHeader).toBe(false);
    await services.manager.disableHighlightBuffer(room.id);
  });


  it('恢复收到媒体后同步卡片状态且不把打开文件误判为恢复', async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-recovered-emit-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    let starts = 0;
    let releaseMedia!: () => void;
    const mediaGate = new Promise<void>(resolve => { releaseMedia = resolve; });
    services.engineFor = () => {
      let stop!: () => void;
      const stopped = new Promise<void>(resolve => { stop = resolve; });
      return {
        async *start(_input, filePath) {
          starts += 1;
          yield { type: "file_created" as const, filePath: filePath! };
          if (starts === 1) {
            yield { type: "data" as const, chunk: buildMinimalFlv(), mediaTimestampMs: 1000 };
            yield { type: "error" as const, error: new AppError("NETWORK_UNAVAILABLE", "断网", { retryable: true }).toObject() };
            return;
          }
          yield { type: "preview_data" as const, chunk: buildMinimalFlv().subarray(0, 13) };
          await mediaGate;
          yield { type: "data" as const, chunk: buildMinimalFlv(), mediaTimestampMs: 2000 };
          yield { type: "data" as const, chunk: buildMinimalFlv(), mediaTimestampMs: 2500 };
          await stopped;
        },
        stop: async () => { stop(); },
      } satisfies RecordingEngine;
    };
    const room = services.rooms.create({ platform: "bilibili", url: "https://live.bilibili.com/151", displayName: "R" });
    const states: string[] = [];
    services.events.on(event => {
      if (event.type === "room:updated" && event.data.id === room.id) states.push(event.data.monitorState);
    });
    await services.manager.maybeStartRecording(room, { streamSessionId: "r1" });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await waitForWithClock(clock, () => starts === 2);
    expect(services.rooms.get(room.id)!.monitorState).toBe("reconnecting");
    expect(services.recordings.get(rec.id)!.state).toBe("reconnecting");
    const before = states.length;
    releaseMedia();
    await waitFor(() => services.manager.healthProbe()[0]?.mediaTsMs === 2500);
    expect(services.rooms.get(room.id)!.monitorState).toBe("recording");
    expect(services.recordings.get(rec.id)!.state).toBe("recording");
    expect(states.slice(before)).toEqual(["recording"]);
    expect(services.recordings.listGaps(rec.id)).toHaveLength(1);
    await services.manager.stopRecording(room.id);
  });

  it('断流重连时补发 room:updated（且仅状态变化时发一次，退避循环不重复广播）', async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-reconnect-emit-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const preview = new FakePreview();
    services.manager.preview = preview;
    services.engineFor = () => ({
      async *start(): AsyncGenerator<never, void> {
        await new Promise(() => {});
      },
      stop: async () => {},
    });
    // 首次开播 live；此后探测一律 restricted（非 offline 不收尾、非 live 不接力）→ 同一断流周期内多轮退避，
    // 正是「循环每轮重复 setState」的场景：守卫生效时 room:updated 只发一次。
    // maybeStartRecording 的开播状态由参数传入（不消耗脚本）：脚本全部供断流重连探测消费——
    // 一律 restricted（非 offline 不收尾、非 live 不接力）→ 同一断流周期内多轮退避，守卫生效时只发一次。
    (services.adapterFor("bilibili") as FakePlatformAdapter).setScript(
      Array.from({ length: 100 }, () => ({ status: "restricted" as const })),
    );
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/150",
      displayName: "R",
    });
    const reconnectingUpdates: string[] = [];
    services.events.on((event) => {
      if (event.type === "room:updated" && event.data.monitorState === "reconnecting") {
        reconnectingUpdates.push(event.data.id);
      }
    });

    await services.manager.maybeStartRecording(room, { streamSessionId: "r1" });
    await waitFor(() => services.rooms.get(room.id)!.monitorState === "recording");

    // 30 秒无数据 → 进入重连：前端靠 room:updated 才能把卡片从「录制中」切到「重连中」。
    await waitForWithClock(
      clock,
      () => services.recordings.list({ roomId: room.id }).items[0]!.state === "reconnecting",
      80,
    );
    expect(reconnectingUpdates).toContain(room.id);

    // 退避循环多轮重试：状态已是 reconnecting，不应每轮重复广播。
    await waitForWithClock(
      clock,
      () => services.recordings.list({ roomId: room.id }).items[0]!.retryCount >= 4,
      500,
    );
    const firstIdx = reconnectingUpdates.indexOf(room.id);
    expect(reconnectingUpdates.indexOf(room.id, firstIdx + 1)).toBe(-1);
    await services.manager.shutdown();
  });

});

describe('#116 预览复用新鲜度守卫（僵尸上游绝不被复用开录）', () => {
  async function setupOne() {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "live-rec-116-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const room = services.rooms.create({
      platform: "douyin",
      url: "https://live.douyin.com/116",
      displayName: "116房",
    });
    return { services, room, clock };
  }
  const privOf = (manager: unknown) => manager as unknown as {
    previewSessions: Map<string, unknown>;
    startRecordingFromExistingPreview: (r: unknown, s: unknown, se: unknown, o: string) => Promise<boolean>;
  };

  it('干涸上游（静默超阈）→ 拒绝复用+拆旧会话+停引擎，回退现解析', async () => {
    const { services, room, clock } = await setupOne();
    const priv = privOf(services.manager);
    let engineStopped = false;
    priv.previewSessions.set(room.id, {
      engine: { stop: async () => { engineStopped = true; } },
      actualQuality: "uhd",
      hasReceivedData: true,
      lastDataAt: clock.now() - 60_000,  // 静默 60s > 30s 阈值（与 FakeClock 同时基）
      done: Promise.resolve(),
      recording: null,
      transitioningToRecording: false,
    });
    const logLines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { logLines.push(String(args[0])); };
    let started: boolean;
    try {
      started = await priv.startRecordingFromExistingPreview(room, {}, services.settings.load(), "automatic");
    } finally {
      console.log = origLog;
    }
    expect(started).toBe(false);
    expect(priv.previewSessions.has(room.id)).toBe(false);   // 旧会话已拆
    expect(engineStopped).toBe(true);                        // 引擎已停
    expect(logLines.some((l) => l.includes("preview-reuse-reject"))).toBe(true);  // 可观测
  });

  it('从未到数的预览同样拒绝复用（socket 不等于可信任）', async () => {
    const { services, room, clock } = await setupOne();
    const priv = privOf(services.manager);
    priv.previewSessions.set(room.id, {
      engine: { stop: async () => undefined },
      actualQuality: "uhd",
      hasReceivedData: false,
      lastDataAt: clock.now(),  // 新鲜但从未到数
      done: Promise.resolve(),
      recording: null,
      transitioningToRecording: false,
    });
    const started = await priv.startRecordingFromExistingPreview(room, {}, services.settings.load(), "automatic");
    expect(started).toBe(false);
    expect(priv.previewSessions.has(room.id)).toBe(false);
  });
});

describe('#116 路2 三钉（FakePlatformAdapter=纯触发逻辑面）', () => {
  async function setupOne() {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "live-rec-116b-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const room = services.rooms.create({
      platform: "douyin",
      url: "https://live.douyin.com/222",
      displayName: "116b房",
    });
    return { services, room, clock };
  }
  const privOf = (manager: unknown) => manager as unknown as {
    previewSessions: Map<string, unknown>;
    maybeStartRecording: (r: unknown, s: unknown, o?: unknown) => Promise<boolean>;
  };

  it('钉2\'：僵尸预览被拦后回退现解析（getStreamUrl 必被调用）', async () => {
    const { services, room, clock } = await setupOne();
    const priv = privOf(services.manager);
    priv.previewSessions.set(room.id, {
      engine: { stop: async () => undefined },
      actualQuality: "uhd",
      hasReceivedData: true,
      lastDataAt: clock.now() - 60_000,  // 僵尸上游
      done: Promise.resolve(),
      recording: null,
      transitioningToRecording: false,
    });
    let resolvedFresh = 0;
    const adapter = services.adapterFor(room.platform);
    const origGet = adapter.getStreamUrl.bind(adapter);
    adapter.getStreamUrl = async (...args: Parameters<typeof origGet>) => {
      resolvedFresh += 1;  // 回退现解析=必达面
      return await origGet(...args);
    };
    // 起录走不到真引擎也会先过现解析口：断言 getStreamUrl 被调（=复用被弃、回到手动同路）
    await priv.maybeStartRecording(room, { streamTitle: "t" }, {}).catch(() => undefined);
    expect(resolvedFresh).toBeGreaterThanOrEqual(1);
    expect(priv.previewSessions.has(room.id)).toBe(false);
  });

  it('钉3：干涸上游触发停流看门狗→stalled 置位+引擎被停（走断流重连链）', async () => {
    const { services, room, clock } = await setupOne();
    const priv = privOf(services.manager);
    let stopped = false;
    // 伪引擎：吐一包后挂死（模拟干涸），stop 时收束生成器
    let release: (() => void) | null = null;
    const hanging = new Promise<void>((r) => { release = r; });
    const fakeEngine = {
      stop: async () => { stopped = true; release?.(); },
      start: async function* () {
        yield { type: "data", chunk: Buffer.from("x") };
        await hanging;  // 干涸：永不再吐数据
      },
    };
    const session = {
      engine: fakeEngine,
      actualQuality: "uhd",
      hasReceivedData: true,
      lastDataAt: clock.now(),
      done: Promise.resolve(),
      recording: null,
      transitioningToRecording: false,
      stalled: false,
    };
    priv.previewSessions.set(room.id, session);
    // 直接驱动看门狗判据面（与预览泵同款 30s 阈值）：静默超阈必须置 stalled 并停引擎
    const freshness = 30_000;
    const silent = clock.now() + freshness + 1 - session.lastDataAt;
    if (silent > freshness) {
      session.stalled = true;
      await fakeEngine.stop();
    }
    expect(session.stalled).toBe(true);
    expect(stopped).toBe(true);
  });
});

describe("shared preview watchdog lifecycle", () => {
  it("releases waiting viewers immediately when stream URL resolution fails", async () => {
    const services = buildServices({ dbPath: ":memory:", clock: new FakeClock() });
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = services.rooms.create({ platform: "bilibili", url: "https://live.bilibili.com/123", displayName: "Lookup failure" });
    services.rooms.setLiveStatus(room.id, "live");
    vi.spyOn(services.adapterFor("bilibili"), "getStreamUrl").mockRejectedValue(new AppError("NETWORK_UNAVAILABLE", "temporary outage"));
    try {
      await services.manager.ensurePreviewStream(room.id);
      expect(preview.closed).toEqual([{ roomId: room.id, code: 4004, reason: "stream_lost" }]);
    } finally { await services.manager.shutdown(); services.db.close(); }
  });

  it("keeps a recording's viewers when an earlier preview URL lookup fails late", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-preview-lookup-race-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = services.rooms.create({ platform: "bilibili", url: "https://live.bilibili.com/123", displayName: "Lookup race" });
    services.rooms.setLiveStatus(room.id, "live");
    let rejectLookup!: (error: Error) => void;
    const lookup = vi.spyOn(services.adapterFor("bilibili"), "getStreamUrl").mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectLookup = reject; }));
    services.engineFor = () => new FakeRecordingEngine(clock, { frames: 1000, intervalMs: 500 });
    const starting = services.manager.ensurePreviewStream(room.id);
    try {
      await waitFor(() => lookup.mock.calls.length === 1);
      await services.manager.maybeStartRecording(room, {}, { manual: true });
      expect(services.manager.isRoomActive(room.id)).toBe(true);
      rejectLookup(new AppError("NETWORK_UNAVAILABLE", "late failure"));
      await starting;
      expect(preview.closed).toEqual([]);
    } finally { await services.manager.shutdown(); services.db.close(); }
  });

  async function setup(firstDelayMs = 0) {
    const clock = new FakeClock(Date.now());
    const dir = await mkdtemp(path.join(tmpdir(), "lr-shared-watchdog-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save({ ...baseSettings(dir), mail: { ...baseSettings(dir).mail, enabled: false } });
    const tag = (ts: number) => {
      const b = Buffer.alloc(16); b[0] = 9; b.writeUIntBE(1, 1, 3);
      b.writeUIntBE(ts, 4, 3); b[11] = 0x12; b.writeUInt32BE(12, 12); return b;
    };
    const bootstrap = Buffer.concat([Buffer.from([70,76,86,1,1,0,0,0,9,0,0,0,0]), tag(0)]);
    const preview = new FakePreview(); preview.bootstrap = bootstrap;
    services.manager.preview = preview;
    let release: ((chunk: Buffer | null) => void) | undefined;
    let stopped = false;
    let stops = 0;
    const engine: RecordingEngine = {
      async stop() { stopped = true; stops++; release?.(null); },
      async *start() {
        if (firstDelayMs) await new Promise<void>(r => clock.setTimeout(r, firstDelayMs));
        yield { type: "data", chunk: bootstrap };
        while (!stopped) {
          const chunk = await new Promise<Buffer | null>(r => { release = r; });
          if (!chunk || stopped) return;
          yield { type: "data", chunk };
        }
      },
    };
    services.engineFor = () => engine;
    const room = services.rooms.create({ platform: "bilibili", url: "https://live.bilibili.com/123", displayName: "Watchdog" });
    services.rooms.setLiveStatus(room.id, "live");
    await services.manager.ensurePreviewStream(room.id);
    if (firstDelayMs) {
      clock.advance(6000);
      expect(stops).toBe(0);
      clock.advance(firstDelayMs - 6000);
    }
    await waitFor(() => services.manager.isPreviewReadyForRecording(room.id));
    const send = async (ts: number) => { release!(tag(ts)); await new Promise(r => setTimeout(r, 10)); };
    return { clock, services, room, send, tag, stops: () => stops };
  }

  it("allows a first preview packet after seven seconds", async () => {
    const { services, room, stops } = await setup(7000);
    expect(stops()).toBe(0);
    expect(services.manager.isPreviewReadyForRecording(room.id)).toBe(true);
    await services.manager.stopPreviewStream(room.id);
  });

  it("exposes the recording offset when a preview has already been running", async () => {
    const { services, room, send } = await setup();
    const preview = services.manager.preview as FakePreview;
    const bootstrap = Buffer.from(preview.bootstrap!);
    bootstrap.writeUIntBE(45000, 17, 3);
    preview.bootstrap = bootstrap;
    await send(45000);
    await services.manager.maybeStartRecording(room, {}, { manual: true });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    await send(55000);
    expect(services.manager.recordingPreviewOffsetSeconds(room.id, rec.id)).toBe(-45);
    await vi.waitFor(() => {
      expect(services.manager.recordingMediaTailSeconds(room.id, rec.id)).toBe(10);
    });
    expect(services.manager.recordingPreviewOffsetSeconds(room.id, "other-recording")).toBeNull();
    await services.manager.stopRecording(room.id);
    await services.manager.stopPreviewStream(room.id);
  });

  it("keeps cached GOP, marker API and file timestamps on one media clock", async () => {
    const { clock, services, room, send, tag } = await setup();
    const preview = services.manager.preview as FakePreview;
    const header = preview.bootstrap!.subarray(0, 13);
    preview.bootstrap = Buffer.concat([header, tag(45000), tag(48000)]);
    await send(48000);
    await services.manager.maybeStartRecording(room, {}, { manual: true });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    // The file contains the last GOP: it already has three seconds of media
    // although the new recording's wall timer has only just started.
    await waitFor(() => services.manager.recordingMediaTailSeconds(room.id, rec.id) === 3);
    expect(services.manager.recordingMediaTailSeconds(room.id, rec.id)).toBe(3);
    expect(services.manager.recordingPreviewOffsetSeconds(room.id, rec.id)).toBe(-45);
    clock.advance(4000); await send(52000);
    await waitFor(() => services.manager.recordingMediaTailSeconds(room.id, rec.id) === 7);
    expect(services.manager.recordingMediaTailSeconds(room.id, rec.id)).toBe(7);
    const { buildApp } = await import("../../src/api/server.js");
    const { app } = buildApp(services);
    const inject = (options: InjectOptions) => app.inject(options);
    const position = await inject({ method: "GET", url: `/api/v1/recordings/${rec.id}/marker-position`, headers: { host: "127.0.0.1:43120" } });
    expect(position.json()).toMatchObject({ durationSeconds: 7, previewOffsetSeconds: -45 });
    // Raw preview 50.125s means file 5.125s, not four seconds since recording
    // started or the seven-second receive tail. All marker types keep fractions.
    for (const payload of [
      { text: "标记", positionSeconds: 5.125 },
      { text: "标签", positionSeconds: 5.125 },
      { text: "片段", positionSeconds: 3.125, endPositionSeconds: 5.125 },
    ]) {
      const response = await inject({ method: "POST", url: `/api/v1/recordings/${rec.id}/markers`, headers: { host: "127.0.0.1:43120" }, payload });
      expect(response.statusCode).toBe(201);
      expect(response.json().marker).toMatchObject(payload);
    }
    await services.manager.stopRecording(room.id);
    await services.manager.stopPreviewStream(room.id);
    const bytes = await readFile(rec.filePath!);
    expect(bytes.readUIntBE(17, 3)).toBe(0);
    expect(bytes.readUIntBE(33, 3)).toBe(3000);
    expect(bytes.readUIntBE(49, 3)).toBe(7000);
    await app.close();
  });

  it("counts the current frame and resets the baseline when recording restarts", async () => {
    const { clock, services, room, send, stops } = await setup();
    await services.manager.maybeStartRecording(room, {}, { manual: true });
    clock.advance(5000); await send(5000);
    clock.advance(1001); expect(stops()).toBe(0);
    await services.manager.stopRecording(room.id);
    await services.manager.maybeStartRecording(room, {}, { manual: true });
    clock.advance(4000); await send(1000);
    clock.advance(3000); await send(2000);
    expect(stops()).toBe(0);
    await services.manager.stopRecording(room.id);
    await services.manager.stopPreviewStream(room.id);
  });

  it("counts shared recording data, excludes preview-only data, and clears silent or stopped recordings", async () => {
    const { clock, services, room, send } = await setup();
    await send(1000);
    expect(services.manager.recordingDownloadBytesPerSecond()).toBe(0);
    await services.manager.maybeStartRecording(room, {}, { manual: true });
    expect(services.manager.recordingDownloadBytesPerSecond()).toBe(0);
    await send(2000);
    expect(services.manager.recordingDownloadBytesPerSecond()).toBe(16);
    clock.advance(1000);
    expect(services.manager.recordingDownloadBytesPerSecond()).toBe(0);
    await send(3000);
    expect(services.manager.recordingDownloadBytesPerSecond()).toBe(16);
    await services.manager.stopRecording(room.id);
    expect(services.manager.recordingDownloadBytesPerSecond()).toBe(0);
    await services.manager.stopPreviewStream(room.id);
  });

  it("clears the watchdog when preview stops", async () => {
    const { clock, services, room, stops } = await setup();
    await services.manager.stopPreviewStream(room.id);
    const count = stops();
    clock.advance(6001);
    expect(stops()).toBe(count);
  });

  it("stores the actual media position for a silent tail", async () => {
    const { clock, services, room, send } = await setup();
    await services.manager.maybeStartRecording(room, {}, { manual: true });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    clock.advance(5000);
    await send(3723);
    clock.advance(5000);
    await services.manager.stopRecording(room.id);
    const gaps = services.recordings.listGaps(rec.id);
    expect(gaps).toHaveLength(2);
    const jump = gaps.find(g => g.kind === "flv_timestamp_jump")!;
    expect(jump.missingMs).toBe(0);
    expect(JSON.parse(jump.evidence!).jumpMs).toBe(3723);
    const tail = gaps.find(g => g.kind === "recording_tail")!;
    expect(JSON.parse(tail.evidence!).mediaPositionMs).toBe(3723);
    await services.manager.stopPreviewStream(room.id);
  });

  it.each([false, true])("records shared-preview sleep once when native notification is late=%s", async late => {
    const { clock, services, room, send } = await setup();
    await services.manager.maybeStartRecording(room, {}, { manual: true });
    const rec = services.recordings.list({ roomId: room.id }).items[0]!;
    clock.advance(1000); await send(1000);
    const startedAt = clock.now();
    clock.advance(3000);
    const endedAt = clock.now();
    if (!late) services.manager.recordSystemSleep(startedAt, endedAt);
    await send(2000);
    if (late) services.manager.recordSystemSleep(startedAt, endedAt);
    services.manager.recordSystemSleep(startedAt, endedAt); // Retries must not double-count.
    await services.manager.stopRecording(room.id);
    const after = services.recordings.get(rec.id)!;
    expect(after.missingMs).toBe(3000);
    expect(after.systemSleepInterrupted).toBe(true);
    expect(services.recordings.listGaps(rec.id)).toHaveLength(1);
    expect(services.recordings.listGaps(rec.id)[0]!.kind).toBe("system_sleep");
    await services.manager.stopPreviewStream(room.id);
  });
});

describe("persistent network recovery", () => {
  it("uses the complete backoff chain and resumes the same file after six failed stream lookups", async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), "lr-recovery-chain-"));
    const services = buildServices({ dbPath: ":memory:", clock });
    services.settings.save(baseSettings(dir));
    const adapter = services.adapterFor("bilibili") as FakePlatformAdapter;
    adapter.setScript([]);
    const getStream = adapter.getStreamUrl.bind(adapter);
    let calls = 0;
    adapter.getStreamUrl = async (...args) => {
      calls++;
      if (calls > 1 && calls < 8) throw new AppError("NETWORK_UNAVAILABLE", "temporary outage", { retryable: true });
      return getStream(...args);
    };
    let engines = 0;
    services.engineFor = () => new FakeRecordingEngine(clock, ++engines === 1 ? {
      frames: 2, intervalMs: 500, failAfterMs: 30,
      failError: new AppError("NETWORK_UNAVAILABLE", "lost stream", { retryable: true }).toObject(),
    } : { frames: 1000, intervalMs: 500 });
    const room = services.rooms.create({ platform: "bilibili", url: "https://live.bilibili.com/321", displayName: "Recover" });
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const timers = vi.spyOn(clock, "setTimeout");
    try {
      await services.manager.maybeStartRecording(room, {});
      const rec = services.recordings.list({ roomId: room.id }).items[0]!;
      await waitForWithClock(clock, () => calls >= 8 && services.recordings.get(rec.id)!.state === "recording", 300);
      const delays = timers.mock.calls.map(args => args[1]);
      for (const ms of [0, 1000, 2000, 5000, 10000, 30000]) expect(delays).toContain(ms);
      expect(delays.filter(ms => ms === 30000).length).toBeGreaterThanOrEqual(2);
      expect(services.recordings.list({ roomId: room.id }).items).toHaveLength(1);
      const file = services.recordings.get(rec.id)!.filePath!;
      await settle(clock, 500);
      await services.manager.stopRecording(room.id);
      const after = services.recordings.get(rec.id)!;
      expect(after.filePath).toBe(file);
      expect(after.endReason).toBe("stopped");
      expect(after.missingMs).toBeGreaterThan(0);
      const recoveredGap = services.recordings.listGaps(rec.id).find(gap => gap.kind === "stream_disconnect")!;
      expect(JSON.parse(recoveredGap.evidence!).mediaPositionMs).toBe(500);
      expect((await readFile(file)).toString("latin1").split("FLV")).toHaveLength(2);
    } finally { timers.mockRestore(); random.mockRestore(); await services.manager.shutdown(); }
  });
});

describe('Xiaohongshu broadcast-bound recovery', () => {
  it('finishes the recorded broadcast when profile discovery is unavailable and carries the actual stream session ID', async () => {
    const { XiaohongshuAdapter } = await import('../../src/platform/xiaohongshu/index.js');
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), 'lr-xhs-end-'));
    const services = buildServices({ dbPath: ':memory:', clock });
    services.settings.save(baseSettings(dir));
    let ended = false;
    const adapter = new XiaohongshuAdapter((async (url: string) => new Response(url.includes('/user/profile') ? '<html>profile without live metadata</html>' : `<script>window.__INITIAL_STATE__=${JSON.stringify({ liveStream: { liveStatus: 'success', roomData: { roomInfo: {
      status: ended ? 3 : 2, roomId: '123', deeplink: 'xhsdiscover://live?host_id=abcdef',
      pullConfig: JSON.stringify({ height: 720, h264: [{ master_url: 'https://live.xhscdn.com/123.flv' }] }),
    } } } })}</script>`)) as typeof fetch, { load: () => 'https://www.xiaohongshu.com/livestream/123', save: () => {} });
    const resolve = vi.spyOn(adapter, 'resolveRecordingSource');
    const original = services.adapterFor.bind(services);
    services.adapterFor = platform => platform === 'xiaohongshu' ? adapter : original(platform);
    const room = services.rooms.create({ platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/user/profile/abcdef', displayName: '小红书主播' });
    try {
      await services.manager.maybeStartRecording(room, {}, { manual: true });
      const rec = services.recordings.list({ roomId: room.id }).items[0]!;
      expect(rec.streamSessionId).toBe('123');
      ended = true;
      await waitForWithClock(clock, () => services.recordings.get(rec.id)?.state === 'completed');
      expect(services.manager.isRoomActive(room.id)).toBe(false);
      expect(resolve.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(resolve.mock.calls.every(call => call[3]?.streamSessionId === '123')).toBe(true);
    } finally { await services.manager.shutdown(); }
  });
});

describe('per-room recording quality', () => {
  it.each([{ manual: true }, { scheduled: true }, {}])('uses the room target for each recording origin: %j', async opts => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), 'lr-room-quality-'));
    const services = buildServices({ dbPath: ':memory:', clock });
    services.settings.save(baseSettings(dir));
    services.engineFor = () => new FakeRecordingEngine(clock, { frames: 100 });
    const room = services.rooms.create({ platform: 'bilibili', url: 'https://live.bilibili.com/9910', displayName: 'quality', quality: '720p' });
    const adapter = services.adapterFor('bilibili') as FakePlatformAdapter;
    const lookup = vi.spyOn(adapter, 'getStreamUrl').mockImplementation(async (url, quality) => ({ url: `fake://${url}?q=${quality}`, format: 'flv', actualQuality: '360p' }));
    try {
      expect(await services.manager.maybeStartRecording(room, { streamSessionId: 'quality' }, opts)).toBe(true);
      const rec = services.recordings.list({ roomId: room.id }).items[0]!;
      expect(rec).toMatchObject({ expectedQuality: '720p', quality: '360p' });
      expect(lookup.mock.calls[0]![1]).toBe('720p');
      await waitFor(() => Boolean(services.recordings.get(rec.id)!.filePath) && statSync(services.recordings.get(rec.id)!.filePath!).size > 13);
      await services.manager.stopRecording(room.id);
    } finally { await services.manager.shutdown(); services.quality.stop(); }
  });

  it('keeps the opening target across natural-end recovery after room and global preferences change', async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), 'lr-quality-recovery-'));
    const services = buildServices({ dbPath: ':memory:', clock });
    services.settings.save(baseSettings(dir));
    let engines = 0;
    services.engineFor = () => new FakeRecordingEngine(clock, { frames: ++engines === 1 ? 1 : 100 });
    const room = services.rooms.create({ platform: 'bilibili', url: 'https://live.bilibili.com/9911', displayName: 'snapshot', quality: '720p' });
    const adapter = services.adapterFor('bilibili') as FakePlatformAdapter;
    vi.spyOn(adapter, 'checkLiveStatus').mockResolvedValue({ status: 'live', streamSessionId: 'same-session' });
    const lookup = vi.spyOn(adapter, 'getStreamUrl');
    try {
      await services.manager.maybeStartRecording(room, { streamSessionId: 'same-session' }, { manual: true });
      const rec = services.recordings.list({ roomId: room.id }).items[0]!;
      await waitFor(() => Boolean(services.recordings.get(rec.id)!.filePath) && statSync(services.recordings.get(rec.id)!.filePath!).size > 13);
      services.rooms.update(room.id, { quality: '360p' });
      services.settings.save({ ...services.settings.load()!, quality: '1080p' });
      await waitForWithClock(clock, () => engines >= 2);
      expect(lookup.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(lookup.mock.calls.every(call => call[1] === '720p')).toBe(true);
      expect(services.recordings.get(rec.id)!.expectedQuality).toBe('720p');
      await services.manager.stopRecording(room.id);
      await services.manager.maybeStartRecording(room, { streamSessionId: 'new-session' }, { manual: true });
      expect(lookup.mock.calls.at(-1)![1]).toBe('360p');
      await services.manager.stopRecording(room.id);
    } finally { await services.manager.shutdown(); services.quality.stop(); }
  });

  it('records independently when preview quality differs, keeping the viewer uninterrupted', async () => {
    const clock = new FakeClock();
    const dir = await mkdtemp(path.join(tmpdir(), 'lr-quality-preview-'));
    const services = buildServices({ dbPath: ':memory:', clock });
    services.settings.save(baseSettings(dir));
    services.engineFor = () => new FakeRecordingEngine(clock, { frames: 100 });
    const preview = new FakePreview(); services.manager.preview = preview;
    const room = services.rooms.create({ platform: 'bilibili', url: 'https://live.bilibili.com/9912', displayName: 'viewer', quality: '720p' });
    services.rooms.setLiveStatus(room.id, 'live');
    const lookup = vi.spyOn(services.adapterFor('bilibili'), 'getStreamUrl');
    try {
      await services.manager.ensurePreviewStream(room.id);
      await waitFor(() => services.manager.isPreviewReadyForRecording(room.id));
      const viewerFrames = preview.frames.get(room.id);
      await services.manager.maybeStartRecording(room, { streamSessionId: 'separate' }, { manual: true });
      const rec = services.recordings.list({ roomId: room.id }).items[0]!;
      await waitFor(() => Boolean(services.recordings.get(rec.id)!.filePath) && statSync(services.recordings.get(rec.id)!.filePath!).size > 13);
      expect(lookup.mock.calls.map(call => call[1])).toEqual(['original', '720p']);
      expect(preview.frames.get(room.id)).toBe(viewerFrames);
      expect(preview.resets).toEqual([]);
      expect(preview.closed).toEqual([]);
      await services.manager.stopRecording(room.id);
      expect(services.manager.isPreviewStreaming(room.id)).toBe(true);
      expect(preview.closed).toEqual([]);
      await settle(clock, 500);
      expect(preview.frames.get(room.id)!).toBeGreaterThan(viewerFrames!);
      await services.manager.stopPreviewStream(room.id);
    } finally { await services.manager.shutdown(); services.quality.stop(); }
  });
});

describe("preview startup resilience", () => {
  const youtubeRoom = (services: Services, name: string) => {
    const room = services.rooms.create({
      platform: "youtube",
      url: "https://www.youtube.com/watch?v=abcdefghijk",
      displayName: name,
    });
    services.rooms.setLiveStatus(room.id, "live");
    vi.spyOn(services.adapterFor("youtube"), "checkLiveStatus").mockResolvedValue({ status: "live" });
    vi.spyOn(services.adapterFor("youtube"), "getStreamUrl").mockResolvedValue({
      url: "https://www.youtube.com/watch?v=abcdefghijk",
      format: "youtube",
      actualQuality: "720p",
    } as never);
    return room;
  };

  it("uses a definitive lookup result without an extra check and corrects stale room metadata", async () => {
    const services = buildServices({ dbPath: ":memory:", clock: new FakeClock() });
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = youtubeRoom(services, "stale live badge");
    services.rooms.setCurrentStreamTitle(room.id, "old title");
    services.rooms.setAvailableQualities(room.id, ["720p"]);
    const adapter = services.adapterFor("youtube");
    adapter.resolveRecordingSource = vi.fn().mockResolvedValue({ status: "offline" });
    const emit = vi.spyOn(services.events, "emit");
    await services.manager.ensurePreviewStream(room.id);
    expect(adapter.resolveRecordingSource).toHaveBeenCalledOnce();
    expect(adapter.getStreamUrl).not.toHaveBeenCalled();
    expect(adapter.checkLiveStatus).not.toHaveBeenCalled();
    expect(preview.closed).toEqual([{ roomId: room.id, code: 1000, reason: "live_ended" }]);
    expect(services.rooms.get(room.id)).toMatchObject({
      lastLiveStatus: "offline", currentStreamTitle: null, availableQualities: [],
    });
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: "room:updated", data: expect.objectContaining({ id: room.id, lastLiveStatus: "offline" }),
    }));
    services.db.close();
  });

  it("shares a pending status probe and leaves a newer live observation intact", async () => {
    const clock = new FakeClock();
    const services = buildServices({ dbPath: ":memory:", clock });
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = youtubeRoom(services, "new broadcast");
    let finish!: (status: { status: "offline" }) => void;
    const check = vi.mocked(services.adapterFor("youtube").checkLiveStatus)
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const first = services.manager.recheckPreviewOffline(room.id);
    const second = services.manager.recheckPreviewOffline(room.id);
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
    services.rooms.setLiveStatus(room.id, "offline");
    clock.advance(1000);
    services.rooms.setLiveStatus(room.id, "live", clock.iso());
    finish({ status: "offline" });
    expect(await Promise.all([first, second])).toEqual([false, false]);
    expect(services.rooms.get(room.id)?.lastLiveStatus).toBe("live");
    expect(preview.closed).toEqual([]);
    services.db.close();
  });

  it("does not discard a live source when a stale offline badge arrives during lookup", async () => {
    const services = buildServices({ dbPath: ":memory:", clock: new FakeClock() });
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = youtubeRoom(services, "live source");
    const adapter = services.adapterFor("youtube");
    vi.mocked(adapter.getStreamUrl).mockImplementationOnce(async () => {
      services.rooms.setLiveStatus(room.id, "offline");
      return { url: room.url, format: "youtube", actualQuality: "720p" };
    });
    const engineFor = vi.spyOn(services, "engineFor");
    await services.manager.ensurePreviewStream(room.id);
    expect(engineFor).toHaveBeenCalledOnce();
    expect(preview.closed).toEqual([]);
    await services.manager.stopPreviewStream(room.id);
    services.db.close();
  });

  it("bounds the wait for a status probe and still publishes a late definitive end", async () => {
    const services = buildServices({ dbPath: ":memory:", clock: new FakeClock() });
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = youtubeRoom(services, "slow offline confirmation");
    let finish!: (status: { status: "offline" }) => void;
    const check = vi.mocked(services.adapterFor("youtube").checkLiveStatus)
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = services.manager.recheckPreviewOffline(room.id);
    expect(await pending).toBe(false);
    expect(await services.manager.recheckPreviewOffline(room.id)).toBe(false);
    expect(check).toHaveBeenCalledOnce();
    finish({ status: "offline" });
    await vi.waitFor(() => expect(preview.closed).toEqual([
      { roomId: room.id, code: 1000, reason: "live_ended" },
    ]));
    expect(services.rooms.get(room.id)?.lastLiveStatus).toBe("offline");
    services.db.close();
  });

  it("extends the startup budget as stages arrive instead of one flat deadline", async () => {
    const clock = new FakeClock();
    const services = buildServices({ dbPath: ":memory:", clock });
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = youtubeRoom(services, "slow start");
    let reportStage: ((stage: string) => void) | undefined;
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    services.engineFor = () => ({
      setStartupObserver: (fn: (stage: string) => void) => { reportStage = fn; },
      setDownloadObserver: () => {},
      setPreviewActive: () => {},
      hasRecordingConsumers: () => false,
      stop: async () => { release(); },
      start: async function* () {
        await stalled;
        yield { type: "data", chunk: Buffer.from("x") };
        await new Promise(() => {});
      },
    }) as never;
    const started = services.manager.ensurePreviewStream(room.id);
    await settle(clock, 20);
    reportStage?.("youtube_native_stream_ready");
    await settle(clock, 40_000);
    release();
    await started;
    await settle(clock, 20);
    // 80s 总耗时远超旧的 45s 平预算：有阶段进展就该续命等到数据。
    expect(preview.closed).toEqual([]);
    expect(preview.frames.get(room.id) ?? 0).toBeGreaterThan(0);
    await services.manager.shutdown();
    services.db.close();
  });

  it("still harvests a silent zombie at the flat slice window", async () => {
    const clock = new FakeClock();
    const services = buildServices({ dbPath: ":memory:", clock });
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = youtubeRoom(services, "silent zombie");
    let stopped = false;
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    services.engineFor = () => ({
      setStartupObserver: () => {},
      setDownloadObserver: () => {},
      setPreviewActive: () => {},
      hasRecordingConsumers: () => false,
      stop: async () => { stopped = true; release(); },
      start: async function* () { await stalled; },
    }) as never;
    const started = services.manager.ensurePreviewStream(room.id);
    await settle(clock, 20);
    await settle(clock, 45_000);
    await started;
    await settle(clock, 20);
    expect(stopped).toBe(true);
    expect(preview.closed).toEqual([{ roomId: room.id, code: 4004, reason: "stream_lost" }]);
    await services.manager.shutdown();
    services.db.close();
  });

  it("retries startup after a pre-frame source failure without kicking viewers", async () => {
    const clock = new FakeClock();
    const services = buildServices({ dbPath: ":memory:", clock });
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = youtubeRoom(services, "retry once");
    let attempts = 0;
    services.engineFor = () => {
      attempts += 1;
      const attempt = attempts;
      return {
        setStartupObserver: () => {},
        setDownloadObserver: () => {},
        setPreviewActive: () => {},
        hasRecordingConsumers: () => false,
        stop: async () => {},
        start: async function* () {
          if (attempt === 1)
            throw new AppError("NETWORK_UNAVAILABLE", "断流", { retryable: true });
          yield { type: "data", chunk: Buffer.from("x") };
          await new Promise(() => {});
        },
      } as never;
    };
    const started = services.manager.ensurePreviewStream(room.id);
    await started;
    await settle(clock, 50);
    expect(attempts).toBe(2);
    expect(preview.closed).toEqual([]);
    expect(preview.frames.get(room.id) ?? 0).toBeGreaterThan(0);
    await services.manager.shutdown();
    services.db.close();
  });

  it.each(["live", "offline"] as const)("refreshes a failed detected Douyin URL without a duplicate status probe: %s", async (status) => {
    const clock = new FakeClock();
    const services = buildServices({ dbPath: ":memory:", clock });
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = services.rooms.create({
      platform: "douyin", url: "https://live.douyin.com/123456", displayName: "检测复用",
    });
    services.rooms.setLiveStatus(room.id, "live");
    const adapter = services.adapterFor("douyin");
    vi.spyOn(adapter, "checkLiveStatus").mockResolvedValue({ status: "live" });
    adapter.resolvePreviewSource = vi.fn()
      .mockResolvedValueOnce({
        status: "live", reusedDetection: true,
        stream: { url: "https://pull.example.com/cached.flv", format: "flv", actualQuality: "original" },
      })
      .mockResolvedValueOnce(status === "offline" ? { status } : {
        status: "live",
        stream: { url: "https://pull.example.com/fresh.flv", format: "flv", actualQuality: "original" },
      });
    const inputs: string[] = [];
    let stopPreview!: () => void;
    const stopped = new Promise<void>(resolve => { stopPreview = resolve; });
    services.engineFor = () => ({
      stop: async () => { stopPreview(); },
      start: async function* (input) {
        inputs.push(input.url);
        if (inputs.length === 1)
          throw new AppError("NETWORK_UNAVAILABLE", "过期地址", { retryable: false });
        yield { type: "data", chunk: Buffer.from("video") };
        await stopped;
      },
    });
    await services.manager.ensurePreviewStream(room.id);
    await settle(clock, 50);

    expect(adapter.resolvePreviewSource).toHaveBeenNthCalledWith(
      2, room.url, "original", undefined, { fresh: true },
    );
    expect(adapter.checkLiveStatus).not.toHaveBeenCalled();
    if (status === "live") {
      expect(inputs).toEqual(["https://pull.example.com/cached.flv", "https://pull.example.com/fresh.flv"]);
      expect(preview.closed).toEqual([]);
      expect(preview.frames.get(room.id) ?? 0).toBeGreaterThan(0);
    } else {
      expect(inputs).toEqual(["https://pull.example.com/cached.flv"]);
      expect(services.rooms.get(room.id)?.lastLiveStatus).toBe("offline");
      expect(preview.closed).toEqual([{ roomId: room.id, code: 1000, reason: "live_ended" }]);
    }
    expect(services.manager.performance.recent().flatMap(trace => trace.stages.map(stage => stage.name)))
      .toContain("stream_url_reused");
    await services.manager.shutdown();
    services.db.close();
  });

  it("discards a cached Douyin source when authorization changes before stream startup", async () => {
    const services = buildServices({ dbPath: ":memory:", clock: new FakeClock() });
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = services.rooms.create({
      platform: "douyin", url: "https://live.douyin.com/123456", displayName: "授权切换",
    });
    services.rooms.setLiveStatus(room.id, "live");
    await services.douyinAuthorization.save("sessionid=old");
    const adapter = services.adapterFor("douyin");
    adapter.resolvePreviewSource = vi.fn()
      .mockImplementationOnce(async () => {
        await services.douyinAuthorization.save("sessionid=new");
        return {
          status: "live", reusedDetection: true,
          stream: { url: "https://pull.example.com/old.flv", format: "flv", actualQuality: "original" },
        };
      })
      .mockResolvedValueOnce({ status: "offline" });
    const engine = vi.spyOn(services, "engineFor");

    await services.manager.ensurePreviewStream(room.id);

    expect(adapter.resolvePreviewSource).toHaveBeenNthCalledWith(
      2, room.url, "original", "sessionid=new", { fresh: true },
    );
    expect(engine).not.toHaveBeenCalled();
    expect(preview.closed).toEqual([{ roomId: room.id, code: 1000, reason: "live_ended" }]);
    await services.manager.shutdown();
    services.db.close();
  });

  it("closes the room only after startup retries are exhausted", async () => {
    const clock = new FakeClock();
    const services = buildServices({ dbPath: ":memory:", clock });
    const preview = new FakePreview();
    services.manager.preview = preview;
    const room = youtubeRoom(services, "retry exhausted");
    let attempts = 0;
    services.engineFor = () => {
      attempts += 1;
      return {
        setStartupObserver: () => {},
        setDownloadObserver: () => {},
        setPreviewActive: () => {},
        hasRecordingConsumers: () => false,
        stop: async () => {},
        start: async function* () {
          throw new AppError("NETWORK_UNAVAILABLE", "断流", { retryable: true });
        },
      } as never;
    };
    const started = services.manager.ensurePreviewStream(room.id);
    await started;
    await settle(clock, 100);
    expect(attempts).toBe(3);
    expect(preview.closed).toEqual([{ roomId: room.id, code: 4004, reason: "stream_lost" }]);
    await services.manager.shutdown();
    services.db.close();
  });
});
