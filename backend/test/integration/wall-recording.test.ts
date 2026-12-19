import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/api/server.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { FakeClock } from "../../src/core/clock.js";
import { buildServices } from "../../src/core/services.js";
import { buildMinimalFlv } from "../../src/platform/fake-adapter.js";
import type { WallSnapshot, WallTask } from "../../src/recorder/wall-types.js";
import { FakeDiskGuard } from "../../src/storage/disk-guard.js";
import { resolveBin } from "../../src/utils/ffmpeg.js";

const ffmpeg = resolveBin("ffmpeg");
const ffprobe = resolveBin("ffprobe");
const hasMedia =
  spawnSync(ffmpeg, ["-version"]).status === 0 &&
  spawnSync(ffprobe, ["-version"]).status === 0;
const url = "/api/v1/wall-recordings";
const headers = { host: "127.0.0.1:43120" };

function media(binary: string, args: string[]): Buffer {
  const result = spawnSync(binary, args, {
    timeout: 8000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.status !== 0)
    throw new Error(result.stderr?.toString() ?? String(result.error));
  return result.stdout;
}

function pixel(file: string, second: number, x: number, y: number): number[] {
  return [
    ...media(ffmpeg, [
      "-loglevel",
      "error",
      "-ss",
      String(second),
      "-i",
      file,
      "-frames:v",
      "1",
      "-filter_threads",
      "1",
      "-vf",
      `crop=2:2:${x}:${y},format=rgb24`,
      "-threads:v",
      "1",
      "-f",
      "rawvideo",
      "pipe:1",
    ]).subarray(0, 3),
  ];
}

function audioSignal(file: string, second: number) {
  const bytes = media(ffmpeg, [
    "-loglevel",
    "error",
    "-ss",
    String(second),
    "-i",
    file,
    "-t",
    "0.25",
    "-vn",
    "-ac",
    "1",
    "-ar",
    "8000",
    "-f",
    "s16le",
    "pipe:1",
  ]);
  let peak = 0;
  const samples: number[] = [];
  for (let index = 0; index < bytes.length; index += 2) {
    const sample = bytes.readInt16LE(index);
    samples.push(sample);
    peak = Math.max(peak, Math.abs(sample));
  }
  expect(samples).toHaveLength(2000);
  return {
    peak,
    tone: (frequency: number) => amplitude(samples, frequency),
    redLevel: redLevel(samples),
  };
}

function amplitude(samples: number[], frequency: number) {
  let real = 0;
  let imaginary = 0;
  for (const [index, sample] of samples.entries()) {
    const phase = (2 * Math.PI * frequency * index) / 8000;
    real += sample * Math.cos(phase);
    imaginary += sample * Math.sin(phase);
  }
  return (2 * Math.hypot(real, imaginary)) / samples.length;
}

// Measure gain independently of a late input packet. Each 50 ms window
// contains exactly 22 red cycles and 44 blue cycles at 8 kHz.
function redLevel(samples: number[]) {
  const levels = [];
  for (let i = 0; i < samples.length; i += 400) {
    levels.push(amplitude(samples.slice(i, i + 400), 440));
  }
  return levels.sort((a, b) => a - b)[2]!;
}

it("measures steady gain even when the first input packet arrives late", () => {
  const tone = Array.from(
    { length: 2000 },
    (_, i) => 3000 * Math.sin((2 * Math.PI * 440 * i) / 8000),
  );
  const delayed = tone.map((value, i) => (i < 350 ? 0 : value));
  const quiet = tone.map((value) => value * 0.25);
  expect(redLevel(quiet) / redLevel(delayed)).toBeCloseTo(0.25, 5);
});

describe.skipIf(!hasMedia)("live wall recordings", () => {
  it("counts download traffic once per upstream shared by wall slots and single-room recordings", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lr-wall-download-speed-"));
    const services = buildServices({
      dbPath: ":memory:",
      clock: new FakeClock(),
    });
    services.settings.save({
      ...structuredClone(DEFAULT_SETTINGS),
      recordingDirectory: dir,
      encodingMode: "software",
      wallRecordingQuality: "720p",
      diskGuard: { minFreeBytes: 0, minFreePercent: 0 },
    });
    const addRoom = (number: number) =>
      services.rooms.create({
        platform: "bilibili",
        url: `https://live.bilibili.com/${number}`,
        displayName: `room ${number}`,
      });
    const first = addRoom(1);
    const second = addRoom(2);
    const rooms = [first, second, addRoom(3)];
    const { app } = buildApp(services);
    const speed = async () =>
      (
        await app.inject({ url: "/api/v1/service/download-speed", headers })
      ).json().bytesPerSecond;
    try {
      for (const room of rooms) {
        services.rooms.setLiveStatus(room.id, "live");
        await services.manager.ensurePreviewStream(room.id);
      }
      await vi.waitFor(() => {
        expect(
          rooms.every((room) =>
            services.manager.isPreviewReadyForRecording(room.id),
          ),
        ).toBe(true);
      });
      const upstreamBytes = buildMinimalFlv().length;
      expect(await speed()).toBe(0);
      const started = await app.inject({
        method: "POST",
        url,
        headers,
        payload: {
          grid: "3x1",
          slots: [first.id, first.id, second.id],
          revision: 0,
        },
      });
      expect(started.statusCode, started.body).toBe(201);
      const { task } = started.json<{ task: WallTask }>();
      expect(await speed()).toBe(upstreamBytes * 2);

      await services.manager.maybeStartRecording(first, {}, { manual: true });
      expect(services.manager.isRoomActive(first.id)).toBe(true);
      expect(await speed()).toBe(upstreamBytes * 2);

      const updated = await app.inject({
        method: "PATCH",
        url: `${url}/${task.id}`,
        headers,
        payload: { grid: "3x1", slots: [first.id], revision: 1 },
      });
      expect(updated.statusCode, updated.body).toBe(200);
      expect(await speed()).toBe(upstreamBytes);

      await app.inject({
        method: "POST",
        url: `${url}/${task.id}/stop`,
        headers,
      });
      expect(await speed()).toBe(upstreamBytes);
      await services.manager.stopRecording(first.id);
      expect(await speed()).toBe(0);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("keeps one 1080p/30 file through layout, audio, disconnect and rejoin changes", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lr-wall-media-"));
    const services = buildServices({ dbPath: ":memory:" });
    services.settings.save({
      ...structuredClone(DEFAULT_SETTINGS),
      recordingDirectory: dir,
      encodingMode: "software",
      diskGuard: { minFreeBytes: 0, minFreePercent: 0 },
    });
    const red = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/1",
      displayName: "red",
    }).id;
    const blue = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/2",
      displayName: "blue",
    }).id;
    const { app, preview } = buildApp(services);
    const counts: number[] = [];
    const unsubscribe = services.events.on((event) => {
      if (event.type === "service:status")
        counts.push(event.data.activeRecordings);
    });
    const activeCount = async () =>
      (await app.inject({ url: "/api/v1/service/status", headers })).json()
        .serviceStatus.activeRecordings;
    const producers = new Map<string, ChildProcess>();
    function startSource(roomId: string, color: string, frequency: number) {
      const size = color === "blue" ? "180x320" : "320x180";
      const child = spawn(
        ffmpeg,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-re",
          "-f",
          "lavfi",
          "-i",
          `color=${color}:s=${size}:r=30`,
          "-re",
          "-f",
          "lavfi",
          "-i",
          `sine=frequency=${frequency}:sample_rate=48000`,
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-threads:v",
          "1",
          "-g",
          "15",
          "-c:a",
          "aac",
          "-flush_packets",
          "1",
          "-f",
          "flv",
          "pipe:1",
        ],
        { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
      );
      producers.set(roomId, child);
      child.stdout.on("data", (chunk: Buffer) => {
        if (producers.get(roomId) === child)
          preview.broadcastFrame(roomId, chunk);
      });
    }
    const current = async () =>
      (
        await app.inject({ method: "GET", url: `${url}/current`, headers })
      ).json<{ task: WallTask }>().task;
    const ready = (ids: string[]) =>
      vi.waitFor(
        async () => {
          expect((await current()).connectedRoomIds.sort()).toEqual(
            ids.toSorted(),
          );
        },
        { timeout: 4000, interval: 40 },
      );

    try {
      startSource(red, "red", 440);
      startSource(blue, "blue", 880);
      await vi.waitFor(
        () => {
          expect(preview.recordingBootstrap(red)?.length).toBeGreaterThan(500);
          expect(preview.recordingBootstrap(blue)?.length).toBeGreaterThan(500);
        },
        { timeout: 4000 },
      );
      const initial = { grid: "2x2", slots: [red, blue], revision: 0 } as const;
      const started = await app.inject({
        method: "POST",
        url,
        headers,
        payload: initial,
      });
      expect(started.statusCode, started.body).toBe(201);
      const { task } = started.json<{ task: WallTask }>();
      expect(await activeCount()).toBe(1);
      expect(counts.at(-1)).toBe(1);
      expect(task.snapshot.audioGains).toEqual({ [red]: 1, [blue]: 1 });
      expect(preview.hasClients(red)).toBe(true);
      expect(
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/service/power",
            headers,
          })
        ).json().preventSleep,
      ).toBe(true);
      const patch = async (snapshot: WallSnapshot) => {
        const result = await app.inject({
          method: "PATCH",
          url: `${url}/${task.id}`,
          headers,
          payload: snapshot,
        });
        expect(result.statusCode, result.body).toBe(200);
        return result.json<{ task: WallTask }>().task;
      };
      const time = () => (Date.now() - Date.parse(task.startedAt)) / 1000;
      await ready([red, blue]);
      const before = time() + 0.3;
      await delay(650);
      const swapped = time() + 0.45;
      await patch({
        ...initial,
        slots: [blue, red],
        audioGains: { [red]: 0.25, [blue]: 0 },
        revision: 1,
      });
      expect((await patch(task.snapshot)).snapshot.revision).toBe(1);
      await delay(1400);
      const redAudio = time() - 0.85;
      expect(
        (
          await patch({
            grid: "3x1",
            slots: [red, red, blue],
            audioGains: { [red]: 0, [blue]: 1 },
            revision: 2,
          })
        ).snapshot.audioGains,
      ).toEqual({ [red]: 0, [blue]: 1 });
      await delay(1450);
      const mirrored = time() - 0.45;
      const blueAudio = time() - 0.85;
      producers.get(blue)?.kill("SIGKILL");
      producers.delete(blue);
      preview.closeRoom(blue, 4004, "stream_lost");
      await ready([red]);
      const lost = time() + 0.35;
      await delay(750);
      startSource(blue, "blue", 880);
      await ready([red, blue]);
      const lostRecovery = time() + 0.4;
      await delay(750);
      const empty = time() + 0.4;
      expect(
        (await patch({ grid: "3x3", slots: [], audioGains: {}, revision: 3 }))
          .snapshot.audioGains,
      ).toEqual({});
      await delay(750);
      const ninety = [null, null, null, null, null, null, null, null, red];
      await patch({
        grid: "3x3",
        slots: ninety,
        audioGains: { [red]: 0 },
        revision: 4,
      });
      await ready([red]);
      const bottomRight = time() + 0.35;
      await delay(700);

      const stopped = await app.inject({
        method: "POST",
        url: "/api/v1/rooms/stop-recording-all",
        headers,
      });
      expect(stopped.json()).toEqual({ stopped: [task.id], failed: [] });
      expect(await activeCount()).toBe(0);
      expect(counts.at(-1)).toBe(0);
      const saved = await current();
      expect(saved.state, saved.error ?? "").toBe("completed");
      expect(saved.error).toBeNull();
      const file = saved.filePath!;
      const stream = media(ffprobe, [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,r_frame_rate",
        "-of",
        "csv=p=0",
        file,
      ]);
      expect(stream.toString().trim()).toBe("1920,1080,30/1");
      expect(saved.durationMs / 1000).toBeCloseTo(time(), 0);
      expect(pixel(file, before, 480, 270)[0]).toBeGreaterThan(200);
      expect(pixel(file, swapped, 480, 270)[2]).toBeGreaterThan(200);
      expect(pixel(file, swapped, 100, 270)).toEqual([0, 0, 0]);
      expect(pixel(file, mirrored, 320, 540)[0]).toBeGreaterThan(200);
      expect(pixel(file, mirrored, 960, 540)[0]).toBeGreaterThan(200);
      expect(pixel(file, lost, 1600, 540)).toEqual([0, 0, 0]);
      expect(pixel(file, lostRecovery, 1600, 540)[2]).toBeGreaterThan(200);
      expect(pixel(file, empty, 960, 540)).toEqual([0, 0, 0]);
      expect(pixel(file, bottomRight, 1600, 900)[0]).toBeGreaterThan(200);
      const both = audioSignal(file, before);
      expect(both.tone(440)).toBeGreaterThan(1000);
      expect(both.tone(880)).toBeGreaterThan(1000);
      const redOnly = audioSignal(file, redAudio);
      expect(redOnly.redLevel / both.redLevel).toBeCloseTo(0.25, 1);
      expect(redOnly.tone(880)).toBeLessThan(30);
      expect(audioSignal(file, lost).peak).toBeLessThan(15);
      const blueOnly = audioSignal(file, blueAudio);
      expect(blueOnly.tone(880)).toBeGreaterThan(1000);
      expect(blueOnly.tone(440)).toBeLessThan(30);
      expect(
        (await app.inject({ method: "GET", url, headers })).json().items[0].id,
      ).toBe(task.id);
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: `${url}/${task.id}`,
            headers,
          })
        ).statusCode,
      ).toBe(204);
      await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      unsubscribe();
      for (const producer of producers.values()) producer.kill("SIGKILL");
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 25_000);

  it("checks disk space and recovers an unfinished MP4 through the history route", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lr-wall-recovery-"));
    const services = buildServices({ dbPath: ":memory:" });
    services.settings.save({
      ...structuredClone(DEFAULT_SETTINGS),
      recordingDirectory: dir,
    });
    (services.diskGuard as FakeDiskGuard).setSpace({
      freeBytes: 0,
      totalBytes: 1000,
    });
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/3",
      displayName: "disk",
    });
    const file = path.join(dir, "interrupted.mp4");
    const temp = path.join(dir, "temporary.mp4");
    media(ffmpeg, [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=s=2560x1440:r=30:d=1",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-threads",
      "2",
      "-movflags",
      "+empty_moov+frag_keyframe",
      temp,
    ]);
    await rename(temp, `${file}.partial`);
    services.db
      .prepare(
        "INSERT INTO wall_recordings (id, title, state, startedAt, filePath) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        "interrupted",
        "直播墙",
        "recording",
        new Date().toISOString(),
        file,
      );
    const { app } = buildApp(services);
    try {
      const history = await app.inject({ method: "GET", url, headers });
      expect(history.json().items[0]).toMatchObject({
        state: "completed",
        filePath: file,
        error: "上次录制意外中断",
      });
      const start = await app.inject({
        method: "POST",
        url,
        headers,
        payload: {
          grid: "2x2",
          slots: [room.id],
          audioRoomId: null,
          revision: 0,
        },
      });
      expect(start.json().error.code).toBe("DISK_SPACE_INSUFFICIENT");
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves a source audio delay after starting and reconnecting a burst-delivered stream", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lr-wall-av-sync-"));
    const services = buildServices({ dbPath: ":memory:" });
    services.settings.save({
      ...structuredClone(DEFAULT_SETTINGS),
      recordingDirectory: dir,
      encodingMode: "software",
      wallRecordingQuality: "720p",
      diskGuard: { minFreeBytes: 0, minFreePercent: 0 },
    });
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/6",
      displayName: "av-sync",
    });
    const { app, preview } = buildApp(services);
    const source = (color: string) =>
      media(ffmpeg, [
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=${color}:s=320x180:r=30:d=3`,
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000:duration=0.6",
        "-af",
        "asetpts=PTS+1.5/TB",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-threads:v",
        "1",
        "-g",
        "15",
        "-c:a",
        "aac",
        "-f",
        "mpegts",
        "pipe:1",
      ]);
    const waitForSource = (connected: boolean) =>
      vi.waitFor(
        async () => {
          const response = await app.inject({ url: `${url}/current`, headers });
          expect(
            response
              .json<{ task: WallTask }>()
              .task.connectedRoomIds.includes(room.id),
          ).toBe(connected);
        },
        { timeout: 4000 },
      );
    const captureSource = async (chunk: Buffer) => {
      preview.broadcastFrame(room.id, chunk);
      await waitForSource(true);
      // The source's 1.5 s delay is relative to its first picture, not to
      // delivery of the compressed burst or the start of FFmpeg probing.
      await delay(2100);
    };
    try {
      const red = source("red");
      const blue = source("blue");
      const { task } = (
        await app.inject({
          method: "POST",
          url,
          headers,
          payload: { grid: "2x2", slots: [room.id], revision: 0 },
        })
      ).json<{ task: WallTask }>();
      await captureSource(red);
      preview.closeRoom(room.id, 4004, "stream_lost");
      await waitForSource(false);
      await delay(650);
      await captureSource(blue);
      const { task: saved } = (
        await app.inject({
          method: "POST",
          url: `${url}/${task.id}/stop`,
          headers,
        })
      ).json<{ task: WallTask }>();
      expect(saved.state).toBe("completed");
      const frames = media(ffmpeg, [
        "-v",
        "error",
        "-i",
        saved.filePath!,
        "-vf",
        "crop=2:2:100:100,scale=1:1,format=rgb24",
        "-threads:v",
        "1",
        "-f",
        "rawvideo",
        "pipe:1",
      ]);
      const pcm = media(ffmpeg, [
        "-v",
        "error",
        "-i",
        saved.filePath!,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "8000",
        "-f",
        "s16le",
        "pipe:1",
      ]);
      const firstColor = (channel: number) =>
        Math.floor(
          frames.findIndex((value, i) => i % 3 === channel && value > 150) / 3,
        ) / 30;
      const firstAudioBetween = (start: number, end: number) => {
        const endByte = Math.min(pcm.length, Math.floor(end * 8000) * 2);
        for (let i = Math.floor(start * 8000) * 2; i < endByte; i += 2) {
          if (Math.abs(pcm.readInt16LE(i)) > 500) return i / 16_000;
        }
      };
      const initialVideo = firstColor(0);
      const reconnectedVideo = firstColor(2);
      expect(initialVideo, "initial red picture").toBeGreaterThanOrEqual(0);
      expect(reconnectedVideo, "reconnected blue picture").toBeGreaterThan(
        initialVideo,
      );
      for (const [phase, video, end] of [
        ["start", initialVideo, reconnectedVideo],
        ["reconnect", reconnectedVideo, pcm.length / 16_000],
      ] as const) {
        const audio = firstAudioBetween(video, end);
        expect(audio, `missing tone after ${phase}`).toBeDefined();
        const lag = audio! - video;
        expect(lag).toBeGreaterThan(1.3);
        expect(lag).toBeLessThan(1.7);
      }
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("retries temporary recovery failures when the recording directory becomes readable", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lr-wall-retry-"));
    const services = buildServices({ dbPath: ":memory:" });
    const file = path.join(dir, "unmounted.mp4");
    const broken = path.join(dir, "broken.mp4");
    const insert = services.db.prepare(
      "INSERT INTO wall_recordings (id, title, state, startedAt, filePath) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run(
      "interrupted",
      "直播墙",
      "recording",
      new Date().toISOString(),
      file,
    );
    insert.run(
      "broken",
      "坏文件",
      "recording",
      new Date().toISOString(),
      broken,
    );
    await writeFile(`${broken}.partial`, "invalid media");
    const { app } = buildApp(services);
    try {
      const history = async () =>
        (await app.inject({ url, headers })).json<{ items: WallTask[] }>()
          .items;
      const pending = await history();
      expect(pending.find((row) => row.id === "interrupted")?.state).toBe(
        "recovery_pending",
      );
      expect(pending.find((row) => row.id === "broken")?.state).toBe("failed");

      const valid = media(ffmpeg, [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=s=1280x720:r=30:d=1",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-threads:v",
        "1",
        "-movflags",
        "+empty_moov+frag_keyframe",
        "-f",
        "mp4",
        "pipe:1",
      ]);
      await writeFile(`${file}.partial`, valid);
      await writeFile(`${broken}.partial`, valid);
      const recovered = await history();
      expect(recovered.find((row) => row.id === "interrupted")).toMatchObject({
        state: "completed",
        filePath: file,
      });
      expect(recovered.find((row) => row.id === "broken")?.state).toBe(
        "failed",
      );
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { quality: "720p", width: 1280, height: 720 },
    { quality: "1440p", width: 2560, height: 1440 },
    { quality: "4k", width: 3840, height: 2160 },
  ])(
    "records $quality at $width×$height and keeps those dimensions until stop",
    async ({ quality, width, height }) => {
      const dir = await mkdtemp(path.join(tmpdir(), "lr-wall-resolution-"));
      const services = buildServices({ dbPath: ":memory:" });
      services.settings.save({
        ...structuredClone(DEFAULT_SETTINGS),
        recordingDirectory: dir,
        encodingMode: "software",
        diskGuard: { minFreeBytes: 0, minFreePercent: 0 },
      });
      const room = services.rooms.create({
        platform: "bilibili",
        url: "https://live.bilibili.com/5",
        displayName: "resolution",
      });
      const { app, preview } = buildApp(services);
      const setQuality = (wallRecordingQuality: string) =>
        app.inject({
          method: "PUT",
          url: "/api/v1/settings",
          headers,
          payload: { wallRecordingQuality },
        });
      try {
        const source = media(ffmpeg, [
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=red:s=320x180:r=30:d=3",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-threads",
          "1",
          "-g",
          "15",
          "-f",
          "mpegts",
          "pipe:1",
        ]);
        expect((await setQuality(quality)).statusCode).toBe(200);
        const started = await app.inject({
          method: "POST",
          url,
          headers,
          payload: {
            grid: "3x3",
            slots: [...Array(8).fill(null), room.id],
            audioGains: { [room.id]: 0 },
            revision: 0,
          },
        });
        expect(started.statusCode, started.body).toBe(201);
        const { task } = started.json<{ task: WallTask }>();
        preview.broadcastFrame(room.id, source);
        await vi.waitFor(
          async () => {
            const response = await app.inject({
              url: `${url}/current`,
              headers,
            });
            expect(
              response.json<{ task: WallTask }>().task.connectedRoomIds,
            ).toContain(room.id);
          },
          { timeout: 4000 },
        );
        expect((await setQuality("1080p")).statusCode).toBe(200);
        await delay(900);
        const { task: saved } = (
          await app.inject({
            method: "POST",
            url: `${url}/${task.id}/stop`,
            headers,
          })
        ).json<{ task: WallTask }>();
        expect(saved.state, saved.error ?? "").toBe("completed");
        const stream = media(ffprobe, [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=width,height,r_frame_rate",
          "-of",
          "csv=p=0",
          saved.filePath!,
        ]);
        expect(stream.toString().trim()).toBe(`${width},${height},30/1`);
        const middle = saved.durationMs / 1000 - 0.3;
        expect(
          pixel(
            saved.filePath!,
            middle,
            Math.floor((width * 5) / 6),
            Math.floor((height * 5) / 6),
          )[0],
        ).toBeGreaterThan(200);
        expect(
          pixel(
            saved.filePath!,
            middle,
            Math.floor(width / 6),
            Math.floor(height / 6),
          ),
        ).toEqual([0, 0, 0]);
      } finally {
        await app.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it("paces burst-delivered MPEG-TS video and finalizes when the service closes", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lr-wall-close-"));
    const services = buildServices({ dbPath: ":memory:" });
    services.settings.save({
      ...structuredClone(DEFAULT_SETTINGS),
      recordingDirectory: dir,
      encodingMode: "software",
      diskGuard: { minFreeBytes: 0, minFreePercent: 0 },
    });
    const room = services.rooms.create({
      platform: "bilibili",
      url: "https://live.bilibili.com/4",
      displayName: "close",
    });
    const { app, preview } = buildApp(services);
    try {
      const burst = media(ffmpeg, [
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=red:s=320x180:r=30:d=1.5[a];color=blue:s=320x180:r=30:d=2[b];[a][b]concat=n=2:v=1:a=0",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-threads",
        "1",
        "-g",
        "15",
        "-f",
        "mpegts",
        "pipe:1",
      ]);
      const started = await app.inject({
        method: "POST",
        url,
        headers,
        payload: {
          grid: "3x1",
          slots: [room.id],
          audioRoomId: null,
          revision: 0,
        },
      });
      expect(started.statusCode, started.body).toBe(201);
      const { task } = started.json<{ task: WallTask }>();
      preview.broadcastFrame(room.id, burst);
      await delay(2900);
      await app.close();
      expect((await stat(task.filePath!)).size).toBeGreaterThan(0);
      expect(pixel(task.filePath!, 0.9, 320, 540)[0]).toBeGreaterThan(200);
      expect(pixel(task.filePath!, 2.3, 320, 540)[2]).toBeGreaterThan(200);
    } finally {
      if (services.db.open) await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
