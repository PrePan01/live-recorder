import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { StreamRecordingEngine } from "../../src/recorder/stream-recorder.js";
import { type RecordingResumeOptions, type MediaRecovery } from "../../src/recorder/engine.js";
import { FlvAssembler } from "../../src/recorder/flv-assembler.js";
import { isFlvSequenceHeader, isFlvVideoKeyframe } from "../../src/recorder/flv-tags.js";
import { resolveBin } from "../../src/utils/ffmpeg.js";

const flv = "https://primary.test/media.flv";
const other = "https://backup.test/media.flv";
const playlist = "https://backup.test/live.m3u8";

function fixture(dir: string) {
  const source = path.join(dir, "ref.flv");
  const ffmpeg = (...args: string[]) => execFileSync(resolveBin("ffmpeg"), ["-v", "error", "-xerror", ...args],
    { timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
  ffmpeg("-f", "lavfi", "-i", "testsrc2=size=192x108:rate=25", "-f", "lavfi", "-i",
    "sine=frequency=440:sample_rate=44100", "-t", "4", "-c:v", "libx264", "-threads", "1",
    "-g", "25", "-sc_threshold", "0", "-bf", "2", "-c:a", "aac", source);
  const ts = ffmpeg("-i", source, "-map", "0", "-c", "copy", "-f", "mpegts", "pipe:1");
  const decoded = (file: string, track: string) => ffmpeg("-i", file, "-map", track,
    "-f", "framemd5", "-").toString().split("\n").filter(x => x.startsWith("0,")).map(x => x.split(",").at(-1));
  return { source, ts, decoded };
}

it.each(["parallel", "history", "playlist-timeout", "incomplete", "early", "other-encoder", "recovered-primary"])("Bilibili FLV recovery with %s", async mode => {
  const dir = await mkdtemp(path.join(tmpdir(), "lr-recovery-"));
  try {
    const { source, ts, decoded } = fixture(dir);
    const file = path.join(dir, "record.flv");
    const tags = new FlvAssembler().push(await readFile(source));
    const head = [tags[0]!, ...tags.slice(1).filter(t => isFlvSequenceHeader(t))];
    const video = tags.filter(t => t[0] === 9 && t[12] === 1);
    const cut = tags.indexOf(video[42]!);
    const before = Buffer.concat(tags.slice(0, cut));
    const from = (idx: number) => Buffer.concat([...head, ...tags.slice(tags.indexOf(video[idx]!))]);
    expect(isFlvVideoKeyframe(video[50]!)).toBe(true);
    const requested: string[] = [];
    const resume: RecordingResumeOptions = {
      append: false, timestampOffsetMs: 0,
      flvJoin: { bilibili: true, sameBroadcast: true, state: { keyframes: [] }, attempt() {} },
    };
    let outcome: MediaRecovery | undefined;
    const fetcher: typeof fetch = async (input, opts) => {
      const url = String(input);
      requested.push(url);
      if (requested.length === 1) return mode === "early" || mode === "recovered-primary"
        ? new Response(new ReadableStream({ start(c) {
          c.enqueue(before);
          if (mode === "recovered-primary") setTimeout(() => {
            c.enqueue(Buffer.concat(tags.slice(cut)));
            c.close();
          }, 1570);
        } })) : new Response(before);
      if (url === other) {
        if (mode === "recovered-primary") {
          return new Promise((_resolve, reject) => opts?.signal?.addEventListener("abort", () => reject(new Error("cancelled"))));
        }
        await new Promise(resolve => setTimeout(resolve, 50));
        return new Response(from(25));
      }
      if (url === flv && mode === "other-encoder") {
        // Simulate a CDN replaying the audio but with a different encoded GOP.
        const backup = from(25);
        const key = new FlvAssembler().push(backup).find(t => isFlvVideoKeyframe(t))!;
        key[key.length - 6] = key[key.length - 6]! ^ 1;
        return new Response(backup);
      }
      if (url === flv) return new Response(from(50));
      if (url === "https://slow.test/live.m3u8") {
        return new Promise((_resolve, reject) => opts?.signal?.addEventListener("abort",
          () => reject(opts.signal?.reason), { once: true }));
      }
      if (url === playlist) return new Response("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:5\n#EXTINF:4,\nchunk.ts\n");
      expect(opts?.signal?.aborted).toBe(false);
      return new Response(mode === "history" || mode === "playlist-timeout" ? ts : ts.subarray(0, -1));
    };
    const run = async () => {
      const engine = new StreamRecordingEngine(fetcher);
      for await (const event of engine.start({
        url: flv, format: "flv", streamSessionId: "live",
        alternateUrls: mode === "early" || mode === "parallel" || mode === "recovered-primary" ? [other] : [],
        recoveryPlaylists: mode === "playlist-timeout" ? ["https://slow.test/live.m3u8", playlist] : [playlist],
      }, file, resume)) {
        if (event.type === "error") throw Error(event.error.message);
        if (event.type === "completed") resume.timestampOffsetMs = event.endTimestampMs!;
        if (event.type === "media_recovery") outcome = event.recovery;
      }
    };
    await run();
    if (mode === "recovered-primary") {
      expect(requested).toEqual([flv, other]);
      expect(outcome).toBeUndefined();
      expect(decoded(file, "0:v")).toEqual(decoded(source, "0:v"));
      return;
    }
    if (mode !== "early") {
      expect(requested).toEqual([flv]);
      resume.append = true;
      await run();
    }
    expect((await readdir(dir)).filter(x => x.endsWith(".flv")).sort()).toEqual(["record.flv", "ref.flv"]);
    if (mode === "other-encoder") {
      expect(outcome).toMatchObject({ method: "audio_clock", missingMs: 320 });
      // The cut is in decode order. Flush the original B frames independently.
      const initial = path.join(dir, "initial.flv");
      await writeFile(initial, before);
      const tail = path.join(dir, "tail.flv");
      await writeFile(tail, from(50));
      expect(decoded(file, "0:v")).toEqual([...decoded(initial, "0:v"), ...decoded(tail, "0:v")]);
      return;
    }
    if (mode === "incomplete") {
      expect(outcome).toMatchObject({ method: "unverified", missingMs: null });
      expect(decoded(file, "0:v")).toHaveLength(92);
      return;
    }
    if (mode === "history" || mode === "playlist-timeout") {
      if (mode === "playlist-timeout") expect(requested.slice(2, 4)).toEqual(["https://slow.test/live.m3u8", playlist]);
      expect(requested).toContain(playlist);
      expect(outcome).toMatchObject({ method: "hls", missingMs: 0, restoredFrames: 8 });
    } else {
      expect(requested).not.toContain(playlist);
      expect(outcome).toMatchObject({ method: "overlap", missingMs: 0, early: mode === "early" });
    }
    for (const track of ["0:v", "0:a"]) expect(decoded(file, track)).toEqual(decoded(source, track));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
