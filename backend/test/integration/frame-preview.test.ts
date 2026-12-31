import { spawnSync } from "node:child_process";
import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { saveYoutubeParts } from "../../src/recorder/youtube-media.js";
import { buildApp } from "../../src/api/server.js";
import { buildServices } from "../../src/core/services.js";
import { PreviewDecoder } from "../../src/recorder/preview-decoder.js";
import { FramePreview } from "../../src/recorder/frame-preview.js";
import { trackedFfmpegCount } from "../../src/recorder/ffmpeg-registry.js";
import {
  scanSeekIndex,
  SeekIndexWriter,
} from "../../src/storage/seek-index.js";
import { resolveBin } from "../../src/utils/ffmpeg.js";

const ffmpeg = resolveBin("ffmpeg");
function run(args: string[], input?: Buffer) {
  const result = spawnSync(ffmpeg, ["-v", "error", ...args], { input });
  if (result.status !== 0) throw Error(String(result.stderr));
  return result.stdout;
}
async function index(file: string) {
  const writer = await SeekIndexWriter.open(file, 0);
  await scanSeekIndex(file, {
    from: 0,
    to: (await stat(file)).size,
    onEntry: (entry) => writer!.note(entry),
  });
  await writer!.close();
}

describe.skipIf(spawnSync(ffmpeg, ["-version"]).status !== 0)(
  "frame previews",
  () => {
    let dir: string;
    let source: string;
    beforeAll(async () => {
      dir = await mkdtemp(path.join(tmpdir(), "lr-frames-"));
      source = path.join(dir, "录像.flv");
      run([
        "-f",
        "lavfi",
        "-i",
        "nullsrc=size=320x180:rate=25,geq=lum=16+N:cb=128:cr=128",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=800:sample_rate=48000",
        "-t",
        "8",
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-g",
        "50",
        "-sc_threshold",
        "0",
        "-bf",
        "3",
        "-c:a",
        "aac",
        source,
      ]);
      await index(source);
    });
    afterAll(async () => {
      if (dir) await rm(dir, { recursive: true, force: true });
    });

    it.each(["flv", "mp4", "mkv", "ts"])(
      "decodes target and keyframe from %s",
      async (ext) => {
        const file = path.join(dir, "录像." + ext);
        if (file !== source) run(["-i", source, "-c", "copy", file]);
        const frames = new FramePreview();
        const read = async (precise: boolean) => {
          const jpeg = await frames.get(
            file,
            5,
            precise,
            new AbortController().signal,
          );
          expect(jpeg?.subarray(0, 2)).toEqual(Buffer.from([255, 216]));
          const pixels = run(
            ["-i", "pipe:0", "-pix_fmt", "gray", "-f", "rawvideo", "-"],
            jpeg!,
          );
          expect(pixels.length).toBe(192 * 108);
          return (pixels[0]! * 219) / 255 / 25;
        };
        const quick = await read(false);
        const exact = await read(true);
        expect(Math.abs(exact - 5)).toBeLessThan(0.16);
        expect(quick).toBeLessThanOrEqual(exact + 0.1);
        expect(quick).toBeGreaterThan(2.8);
        await frames.close();
      },
    );

    it.each([
      ["180x320", "1", "108 192"],
      ["240x240", "1", "192 192"],
      ["320x240", "1", "192 144"],
      ["320x240", "4/3", "192 108"],
    ])(
      "preserves the display ratio of %s with SAR %s",
      async (size, sar, expected) => {
        const file = path.join(dir, "shape-" + size + ".flv");
        run([
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=red:size=" + size + ":rate=25,setsar=" + sar,
          "-t",
          "1",
          "-c:v",
          "libx264",
          "-threads",
          "1",
          file,
        ]);
        await index(file);
        const frames = new FramePreview();
        for (const precise of [false, true]) {
          const image = await frames.get(
            file,
            0.5,
            precise,
            new AbortController().signal,
          );
          expect(image).toBeTruthy();
          const ppm = run(
            [
              "-i",
              "pipe:0",
              "-frames:v",
              "1",
              "-c:v",
              "ppm",
              "-f",
              "image2pipe",
              "-",
            ],
            image!,
          );
          expect(ppm.subarray(0, 32).toString("ascii").split("\n")[1]).toBe(
            expected,
          );
          // A uniform red source must reach both edges of the decoded thumbnail.
          expect(ppm.at(-3)).toBeGreaterThan(200);
          expect(ppm[ppm.indexOf("255\n") + 4]).toBeGreaterThan(200);
        }
        await frames.close();
      },
    );

    it.each([0, 3])(
      "matches one-shot JPEG bytes on shuffled seeks with bf=%i and falls back on decoder failure",
      async (bf) => {
        const file = path.join(dir, "shuffled-" + bf + ".flv");
        run([
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=320x180:rate=30",
          "-t",
          "4",
          "-c:v",
          "libx264",
          "-threads",
          "1",
          "-g",
          "30",
          "-bf",
          String(bf),
          file,
        ]);
        await index(file);
        const baseline = trackedFfmpegCount();
        const frames = new FramePreview();
        const legacy = new FramePreview();
        const signal = new AbortController().signal;
        try {
          for (const second of [2.5, 0.5, 3.5, 1.5]) {
            const image = await frames.get(
              file,
              second,
              false,
              signal,
              "viewer",
            );
            expect(frames.hasDecoder("viewer")).toBe(true);
            expect(trackedFfmpegCount()).toBe(baseline + 1);
            const fail = vi
              .spyOn(PreviewDecoder.prototype, "read")
              .mockResolvedValueOnce(null);
            try {
              const original = await legacy.get(
                file,
                second,
                false,
                signal,
                "viewer",
              );
              expect(image?.equals(original!)).toBe(true);
              expect(legacy.hasDecoder("viewer")).toBe(false);
            } finally {
              fail.mockRestore();
            }
          }
          await frames.release("other");
          expect(trackedFfmpegCount()).toBe(baseline + 1);
          await frames.release("viewer");
          expect(trackedFfmpegCount()).toBe(baseline);
        } finally {
          await frames.close();
          await legacy.close();
        }
      },
    );

    it("cancels a pending pipe read without leaking its output into the next seek", async () => {
      const frames = new FramePreview();
      const baseline = trackedFfmpegCount();
      const controller = new AbortController();
      const read = PreviewDecoder.prototype.read;
      const spy = vi
        .spyOn(PreviewDecoder.prototype, "read")
        .mockImplementationOnce(function (this: PreviewDecoder, frame, signal) {
          const pending = read.call(this, frame, signal);
          controller.abort();
          return pending;
        });
      try {
        expect(
          await frames.get(source, 1, false, controller.signal, "a"),
        ).toBeNull();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(trackedFfmpegCount()).toBe(baseline);
        const signal = new AbortController().signal;
        expect(await frames.get(source, 5, false, signal, "b")).toBeTruthy();
        expect(frames.hasDecoder("b")).toBe(true);
        await frames.release("a");
        expect(frames.hasDecoder("b")).toBe(true);
        expect(await frames.get(source, 5, true, signal, "b")).toBeTruthy();
        expect(trackedFfmpegCount()).toBe(baseline);
      } finally {
        spy.mockRestore();
        await frames.close();
      }
    });

    it("invalidates cached container thumbnails on file change", async () => {
      const file = path.join(dir, "cache.mp4");
      run(["-i", source, "-c", "copy", file]);
      const frames = new FramePreview();
      const read = () =>
        frames.get(file, 2, false, new AbortController().signal);
      try {
        const first = await read();
        expect(first).toBeTruthy();
        expect(await read()).toBe(first);
        await writeFile(file, "truncated");
        expect(await read()).toBeNull();
      } finally {
        await frames.close();
      }
    });

    it("reuses verified frames across appends and retires idle workers", async () => {
      const file = path.join(dir, "append.flv");
      await writeFile(file, await readFile(source));
      await index(file);
      const frames = new FramePreview();
      const baseline = trackedFfmpegCount();
      const read = () =>
        frames.get(file, 3, false, new AbortController().signal);
      try {
        const first = await read();
        expect(first).toBeTruthy();
        expect(trackedFfmpegCount()).toBe(baseline + 1);
        await appendFile(file, Buffer.from([9, 0, 0]));
        expect(await read()).toBe(first);
        await vi.waitFor(() => expect(trackedFfmpegCount()).toBe(baseline), {
          timeout: 4200,
          interval: 100,
        });
      } finally {
        await frames.close();
      }
    });

    it("shares a quick frame within a GOP, never across precise seeks or a replaced file", async () => {
      const file = path.join(dir, "replace.flv");
      await writeFile(file, await readFile(source));
      await index(file);
      const frames = new FramePreview();
      const read = (second: number, precise = false) =>
        frames.get(file, second, precise, new AbortController().signal);
      const first = await read(2.5);
      expect(first).toBeTruthy();
      expect(await read(3)).toBe(first);
      expect((await read(3, true))?.equals(first!)).toBe(false);
      await writeFile(file, Buffer.alloc((await stat(file)).size));
      expect(await read(3)).toBeNull();
      await frames.close();
    });

    it("uses the local timestamp of a reconnected YouTube part", async () => {
      const file = path.join(dir, "youtube.mkv");
      const part = file + ".part-2.mkv";
      run(["-i", source, "-c", "copy", part]);
      await saveYoutubeParts(file, [
        { path: file, offsetMs: 0, durationMs: 10000 },
        { path: part, offsetMs: 10000, durationMs: 0 },
      ]);
      const frames = new FramePreview();
      expect(
        await frames.get(file, 15, true, new AbortController().signal),
      ).toBeTruthy();
      await frames.close();
    });

    it("drops superseded work and releases the decoder on shutdown", async () => {
      const frames = new FramePreview();
      const baseline = trackedFfmpegCount();
      const requests = Array.from({ length: 30 }, () =>
        frames.get(source, 3, true, new AbortController().signal),
      );
      const results = await Promise.all(requests);
      expect(results.slice(1, -1).every((item) => !item)).toBe(true);
      expect(results.at(-1)).toBeTruthy();
      const last = frames.get(source, 4, true, new AbortController().signal);
      await frames.close();
      expect(await last).toBeNull();
      expect(trackedFfmpegCount()).toBe(baseline);
    });

    it("serves a growing indexed recording and independent history ranges without changing its bytes", async () => {
      const file = path.join(dir, "active.flv");
      const data = await readFile(source);
      const split = Math.floor(data.length * 0.7);
      await writeFile(file, data.subarray(0, split));
      const services = buildServices({ dbPath: ":memory:" });
      const room = services.rooms.create({
        platform: "bilibili",
        url: "https://live.bilibili.com/123",
        displayName: "test",
      });
      const rec = services.recordings.create({
        roomId: room.id,
        roomName: room.displayName,
        platform: room.platform,
        streamSessionId: null,
        streamTitle: "",
      });
      services.recordings.update(rec.id, {
        state: "recording",
        filePath: file,
      });
      const { app } = buildApp(services);
      const get = (suffix: string) =>
        app.inject({
          method: "GET",
          url: "/api/v1/recordings/" + rec.id + suffix,
          headers: { host: "127.0.0.1:43120", range: "bytes=0-255" },
        });
      try {
        expect((await get("/frame?second=-1")).statusCode).toBe(422);
        expect((await get("/frame?second=%20")).statusCode).toBe(422);
        expect((await get("/frame?second=1&second=2")).statusCode).toBe(422);
        expect((await get("/frame?second=5")).statusCode).toBe(204);
        await index(file);
        const preview = get("/frame?second=3&precise=1").then((res) => res);
        await appendFile(file, data.subarray(split));
        expect((await preview).headers["content-type"]).toBe("image/jpeg");
        services.recordings.update(rec.id, { state: "completed" });
        const [image, playback] = await Promise.all([
          get("/frame?second=2&viewer=test"),
          get("/file"),
        ]);
        expect(image.statusCode).toBe(200);
        expect(image.headers["x-preview-session"]).toBe("active");
        expect(image.headers.etag).toBeTruthy();
        const release = await app.inject({
          method: "POST",
          url: "/api/v1/recordings/" + rec.id + "/frame-release?viewer=test",
          headers: { host: "127.0.0.1:43120" },
        });
        expect(release.statusCode).toBe(204);
        expect(image.headers["cache-control"]).toBe("no-store");
        expect(playback.rawPayload).toEqual(data.subarray(0, 256));
        expect((await readFile(file)).equals(data)).toBe(true);
      } finally {
        await app.close();
      }
    });
  },
);
