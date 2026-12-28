import { setTimeout as sleep } from "node:timers/promises";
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

function fixture(dir: string, gop = 25) {
  const source = path.join(dir, "ref.flv");
  const ffmpeg = (...args: string[]) => execFileSync(resolveBin("ffmpeg"), ["-v", "error", "-xerror", ...args],
    { timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
  ffmpeg("-f", "lavfi", "-i", "testsrc2=size=192x108:rate=25", "-f", "lavfi", "-i",
    "sine=frequency=440:sample_rate=44100", "-t", "4", "-c:v", "libx264", "-threads", "1",
    "-g", String(gop), "-sc_threshold", "0", "-bf", "2", "-c:a", "aac", source);
  const ts = ffmpeg("-i", source, "-map", "0", "-c", "copy", "-f", "mpegts", "pipe:1");
  const decoded = (file: string, track: string) => ffmpeg("-i", file, "-map", track,
    "-f", "framemd5", "-").toString().split("\n").filter(x => x.startsWith("0,")).map(x => x.split(",").at(-1));
  return { source, ts, decoded };
}

it.each(["early-third", "long-replay", "parallel", "history", "huya", "douyin", "playlist-timeout", "slow-backup",
  "slow-primary", "expired-head", "rate-limit", "stop-both", "duplicate-list", "sequential", "incomplete", "early",
  "skew", "skew-at-idr", "missing-audio", "missing-video", "missing-after-idr", "idr-no-hls", "retry", "switch-host", "third", "other-encoder", "recovered-primary", "unknown-session", "stop-repair"])("FLV recovery with %s", async mode => {
  const dir = await mkdtemp(path.join(tmpdir(), "lr-recovery-"));
  try {
    const { source, ts, decoded } = fixture(dir, mode === "long-replay" ? 5 : 25);
    const file = path.join(dir, "record.flv");
    const tags = new FlvAssembler().push(await readFile(source));
    const head = [tags[0]!, ...tags.slice(1).filter(t => isFlvSequenceHeader(t))];
    const video = tags.filter(t => t[0] === 9 && t[12] === 1);
    const missingAfterIdr = mode === "missing-after-idr" || mode === "idr-no-hls";
    const cut = tags.indexOf(video[mode === "skew-at-idr" || missingAfterIdr ? 26 : 42]!);
    const before = Buffer.concat(tags.slice(0, cut));
    const from = (idx: number) => Buffer.concat([...head, ...tags.slice(tags.indexOf(video[idx]!))]);
    expect(isFlvVideoKeyframe(video[50]!)).toBe(true);
    const requested: string[] = [];
    const early = mode === "early" || mode === "early-third";
    const stalledList = mode === "playlist-timeout" || mode === "slow-backup";
    const paired = ["huya", "douyin", "stop-repair", "unknown-session", "duplicate-list", "sequential",
      "slow-backup", "expired-head", "stop-both"].includes(mode);
    const resume: RecordingResumeOptions = {
      append: false, timestampOffsetMs: 0,
      flvJoin: { bilibili: !paired && mode !== "long-replay", sameBroadcast: mode !== "unknown-session", state: { keyframes: [] }, attempt() {} },
    };
    let outcome: MediaRecovery | undefined;
    let stop: () => void;
    let cancelled = 0;
    let primaryFailed = false;
    let concurrentLists = false;
    const third = "https://third.test/media.flv";
    const secondList = "https://second.test/live.m3u8";
    const dual = ["sequential", "switch-host", "slow-primary", "expired-head", "rate-limit", "stop-both", "history"].includes(mode);
    const repair = ["expired-head", "slow-primary", "missing-audio", "missing-video", "missing-after-idr", "retry", "switch-host"].includes(mode);
    const fetcher: typeof fetch = async (input, opts) => {
      const url = String(input);
      requested.push(url);
      if (requested.length === 1) return early || mode === "recovered-primary"
        ? new Response(new ReadableStream({ start(c) {
          c.enqueue(before);
          if (mode === "recovered-primary") setTimeout(() => {
            c.enqueue(Buffer.concat(tags.slice(cut)));
            c.close();
          }, 1570);
        } })) : new Response(before);
      if (mode === "long-replay") return new Response(from(0));
      if ((mode === "third" || mode === "early-third") && url.endsWith(".flv"))
        return url === third ? new Response(from(25)) : new Response(null, { status: 503 });
      if (url === flv && ["skew", "skew-at-idr", "missing-audio", "missing-video", "missing-after-idr", "idr-no-hls"].includes(mode)) {
        const tail = tags.slice(tags.indexOf(video[mode === "skew-at-idr" ? 0 : 25]!)).filter(t =>
          mode === "missing-audio" ? t[0] !== 8 || !tags.slice(cut, cut + 18).includes(t) :
            missingAfterIdr ? t !== video[26] :
            mode !== "missing-video" || !video.slice(42, 46).includes(t));
        return new Response(Buffer.concat([...head, ...tail.map(t => {
          if (!mode.startsWith("skew") || t[0] !== 8) return t;
          const copy = Buffer.from(t);
          copy.writeUIntBE(copy.readUIntBE(4, 3) + 300, 4, 3);
          return copy;
        })]));
      }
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
      if (url === secondList && mode === "sequential") concurrentLists = !primaryFailed;
      if (url === playlist && mode === "sequential") {
        await sleep(400, undefined, { signal: opts?.signal ?? undefined });
        primaryFailed = true;
        return new Response(null, { status: 503 });
      }
      if (url === playlist && mode === "duplicate-list") await sleep(400, undefined, { signal: opts?.signal ?? undefined });
      if (url === playlist && mode === "rate-limit") return new Response(null, { status: 429 });
      if (mode === "slow-primary") {
        if (url === secondList) return new Response(null, { status: 503 });
        if (url === playlist) await sleep(500, undefined, { signal: opts?.signal ?? undefined });
      }
      if (mode === "stop-both" || (url === playlist && mode === "stop-repair")) {
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => { cancelled++; reject(new Error("stop")); }, { once: true });
          if (mode === "stop-repair" || url === secondList) stop();
        });
      }
      // Recorded timing: a stalled origin, 4.02 s to fetch the second list,
      // then more than the remaining 680 ms to download its media.
      if (mode === "slow-backup" && (url === playlist || url.endsWith("chunk.ts"))) {
        await sleep(url === playlist ? 4020 : 1100, undefined, { signal: opts?.signal ?? undefined });
      }
      if (mode === "expired-head" && url === playlist) {
        return new Response("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:4\n#EXTINF:4,\nexpired.ts\n#EXTINF:4,\nchunk.ts\n");
      }
      if (url.endsWith("expired.ts")) return new Response(null, { status: 404 });
      if (url === "https://slow.test/live.m3u8") {
        return new Promise((_resolve, reject) => opts?.signal?.addEventListener("abort",
          () => { cancelled++; reject(opts.signal?.reason); }, { once: true }));
      }
      if (url === playlist && mode === "switch-host")
        return new Response("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:5\n#EXTINF:4,\nchunk.ts\n#EXTINF:4,\nlost.ts\n");
      if (url.endsWith("lost.ts")) return new Response(null, { status: 410 });
      if (mode === "retry" && url.endsWith("chunk.ts") &&
          requested.filter(x => x === url).length === 1) return new Response(null, { status: 503 });
      if (url === secondList) return new Response("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:41\n#EXTINF:4,\nchunk.ts\n");
      if (url === playlist && mode === "huya") return new Response("#EXTM3U\n#EXT-X-DISCONTINUITY-SEQUENCE:1\n#EXT-X-MEDIA-SEQUENCE:5\n#EXTINF:4,\nchunk.ts\n");
      if (url === playlist) return new Response("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:5\n#EXTINF:4,\nchunk.ts\n");
      expect(opts?.signal?.aborted).toBe(false);
      return new Response(repair || paired || mode === "history" || stalledList ? ts : ts.subarray(0, -1));
    };
    const run = async () => {
      const engine = new StreamRecordingEngine(fetcher);
      stop = () => { void engine.stop(); };
      for await (const event of engine.start({
        url: flv, format: "flv", streamSessionId: "live",
        alternateUrls: mode === "third" || mode === "early-third" ? [other, third] : mode === "early" || mode === "parallel" || mode === "recovered-primary" ? [other] : [],
        ...(mode === "sequential" ? { recoveryPlaylistMode: "sequential" as const } : {}),
        recoveryPlaylists: mode === "long-replay" || mode === "idr-no-hls" ? [] : mode === "duplicate-list" ? [playlist, playlist]
          : dual ? [playlist, secondList] : stalledList ? ["https://slow.test/live.m3u8", playlist] : [playlist],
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
    if (!early) {
      expect(requested).toEqual([flv]);
      resume.append = true;
      await run();
    }
    expect((await readdir(dir)).filter(x => x.endsWith(".flv")).sort()).toEqual(["record.flv", "ref.flv"]);
    if (mode === "stop-repair" || mode === "stop-both") {
      expect(cancelled).toBe(mode === "stop-both" ? 2 : 1);
      expect(outcome).toBeUndefined();
      expect((await readFile(file)).length).toBe(before.length);
      expect(decoded(file, "0:v")).toHaveLength(42);
      return;
    }
    if (mode === "idr-no-hls") {
      expect(requested).toEqual([flv, flv]);
      expect(outcome?.missingMs).toBeGreaterThanOrEqual(24 * 40);
      const initial = path.join(dir, "initial.flv");
      const tail = path.join(dir, "tail.flv");
      await writeFile(initial, before);
      await writeFile(tail, from(50));
      expect(decoded(file, "0:v")).toEqual([...decoded(initial, "0:v"), ...decoded(tail, "0:v")]);
      return;
    }
    if (mode === "unknown-session") {
      expect(requested).toEqual([flv, flv]);
      expect(outcome).toMatchObject({ method: "unverified", missingMs: null });
      expect(decoded(file, "0:v")).toHaveLength(92);
      return;
    }
    if (mode === "other-encoder") {
      // Eight video frames (320 ms) and fourteen AAC units (325 ms).
      expect(outcome).toMatchObject({ method: "audio_clock", missingMs: Math.round(14 * 1024_000 / 44100) });
      // The cut is in decode order. Flush the original B frames independently.
      const initial = path.join(dir, "initial.flv");
      await writeFile(initial, before);
      const tail = path.join(dir, "tail.flv");
      await writeFile(tail, from(50));
      expect(decoded(file, "0:v")).toEqual([...decoded(initial, "0:v"), ...decoded(tail, "0:v")]);
      return;
    }
    if (mode === "history" || mode === "rate-limit") expect(requested).not.toContain(secondList);
    if (mode === "slow-primary") expect(requested.slice(2)).toEqual([playlist, secondList, "https://backup.test/chunk.ts"]);
    if (mode === "incomplete" || mode === "rate-limit") {
      expect(outcome).toMatchObject({ method: "unverified", missingMs: null });
      expect(decoded(file, "0:v")).toHaveLength(92);
      return;
    }
    if (mode === "third" || mode === "early-third") expect(requested).toContain(third);
    if (mode === "duplicate-list") expect(requested.filter(url => url === playlist)).toHaveLength(1);
    if (mode === "sequential") {
      expect(concurrentLists).toBe(false);
      expect(requested.slice(2)).toEqual([playlist, secondList, "https://second.test/chunk.ts"]);
    }
    if (mode === "retry") expect(requested.filter(x => x.endsWith("chunk.ts"))).toHaveLength(2);
    if (mode === "switch-host") {
      expect(requested).toContain(secondList);
      expect(requested.filter(url => url === playlist)).toHaveLength(1);
    }
    if (mode === "expired-head") {
      expect(requested.slice(2)).toEqual([playlist, "https://backup.test/expired.ts", "https://backup.test/chunk.ts"]);
    }
    if (repair || paired || mode === "history" || stalledList) {
      if (stalledList) {
        expect(cancelled).toBe(1);
        expect(requested.slice(2)).toEqual(["https://slow.test/live.m3u8", playlist, "https://backup.test/chunk.ts"]);
      }
      expect(requested).toContain(playlist);
      expect(outcome).toMatchObject({ method: "hls", missingMs: 0, restoredFrames: mode === "missing-audio" ? 0 : mode === "missing-after-idr" ? 24 : 8 });
    } else {
      expect(requested).not.toContain(playlist);
      if (mode === "long-replay") expect(requested).toEqual([flv, flv]);
      else expect(outcome).toMatchObject({ method: "overlap", missingMs: 0, early });
    }
    const times = (units: Buffer[], type: number) => units.filter(t => t[0] === type && t[12] === 1)
      .map(t => t.readUIntBE(4, 3));
    const written = new FlvAssembler().push(await readFile(file));
    for (const type of [8, 9]) {
      const actual = times(written, type), expected = times(tags, type);
      expect(actual.length).toBe(expected.length);
      expect(Math.max(...actual.map((v, i) => Math.abs(v - expected[i]!)))).toBeLessThanOrEqual(1);
    }
    for (const track of ["0:v", "0:a"]) expect(decoded(file, track)).toEqual(decoded(source, track));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
