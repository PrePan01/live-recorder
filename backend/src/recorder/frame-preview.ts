import { readYoutubeParts } from "./youtube-media.js";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";

import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SeekIndexReader, lookupSeekEntry } from "../storage/seek-index.js";
import {
  MAX_PREVIEW_JPEG,
  PreviewDecoder,
  startPreviewProcess,
} from "./preview-decoder.js";

import {
  type FlvPreviewContext,
  type FlvPreviewFrame,
  createFlvSnapshotStream,
  openFlvClipSource,
  prepareFlvClipInput,
} from "./flv-clip-input.js";

const formats = new Map([
  [".mp4", "mov"],
  [".ts", "mpegts"],
  [".mkv", "matroska"],
  [".webm", "matroska"],
]);
const MAX_KEYFRAME_DISTANCE = 12;
const MAX_BYTES = 12 * 1024 * 1024;

async function jpeg(
  input: string[],
  offset: number,
  signal: AbortSignal,
  stream?: Readable,
) {
  signal.throwIfAborted();
  const { child, closed } = startPreviewProcess(
    [
      "-probesize",
      "256k",
      "-analyzeduration",
      "100000",
      ...input,
      ...(offset > 0 ? ["-ss", String(offset)] : []),
    ],
    ["-frames:v", "1"],
  );
  const kill = () => {
    child.kill("SIGKILL");
  };
  signal.addEventListener("abort", kill, { once: true });
  const chunks: Buffer[] = [];
  let size = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_PREVIEW_JPEG) kill();
    else chunks.push(chunk);
  });
  // FFmpeg closes stdin as soon as it has one frame. Wait for the reader too
  // before releasing the snapshot handle or admitting another decoder.
  const feed = stream
    ? pipeline(stream, child.stdin).catch(() => undefined)
    : undefined;
  if (!stream) child.stdin.end();
  const code = await closed;
  signal.removeEventListener("abort", kill);
  stream?.destroy();
  await feed;
  return code === 0 && size && !signal.aborted ? Buffer.concat(chunks) : null;
}

export class FramePreview {
  private index: (FlvPreviewContext & { path: string }) | undefined;
  private decoder: PreviewDecoder | undefined;
  private decoderIdle: NodeJS.Timeout | undefined;
  private disabledUntil = 0;
  private samples = new Map<string, Buffer>();
  private bytes = 0;
  private active: AbortController | undefined;
  private owner: string | undefined;
  private idle: NodeJS.Timeout | undefined;
  private running: Promise<Buffer | null> | undefined;
  private generation = 0;
  private cooldownUntil = 0;
  private readonly shutdown = new AbortController();

  async close() {
    this.shutdown.abort();
    clearTimeout(this.idle);
    this.clearCache();
    await Promise.all([this.stopDecoder(), this.running]);
  }

  private clearCache() {
    this.index = undefined;
    this.samples.clear();
    this.bytes = 0;
  }

  private async stopDecoder() {
    clearTimeout(this.decoderIdle);
    const decoder = this.decoder;
    if (!decoder) return;
    await decoder.close();
    if (this.decoder === decoder) this.decoder = undefined;
  }

  hasDecoder(owner: string) {
    return this.owner === owner && !!this.decoder;
  }

  async release(owner: string) {
    if (!owner || owner !== this.owner) return;
    this.active?.abort();
    this.owner = undefined;
    await this.stopDecoder();
  }

  private async cached(key: string, load: () => Promise<Buffer | null>) {
    const hit = this.samples.get(key);
    if (hit) {
      this.samples.delete(key);
      this.samples.set(key, hit);
      return hit;
    }
    const image = await load();
    if (image && !this.shutdown.signal.aborted) {
      this.bytes += image.length;
      this.samples.set(key, image);
      while (this.samples.size > 32 || this.bytes > 2 * 1024 * 1024) {
        const [oldest, data] = this.samples.entries().next().value!;
        this.bytes -= data.length;
        this.samples.delete(oldest);
      }
    }
    return image;
  }

  private async decode(frame: FlvPreviewFrame, signal: AbortSignal) {
    if (performance.now() < this.disabledUntil) return null;
    if (!this.decoder?.sequence.equals(frame.sequence)) {
      await this.stopDecoder();
      signal.throwIfAborted();
      this.decoder = new PreviewDecoder(frame.sequence, frame.nalSize);
    }
    const image = await this.decoder.read(frame, signal);
    if (!image) {
      await this.stopDecoder();
      if (!signal.aborted) this.disabledUntil = performance.now() + 30000;
    }
    return image;
  }

  async get(
    path: string,
    second: number,
    precise: boolean,
    signal: AbortSignal,
    owner?: string,
  ) {
    // One decoder, one replaceable waiter. Never touch the player's seek sessions.
    const generation = ++this.generation;
    const stale = () =>
      generation !== this.generation ||
      signal.aborted ||
      this.shutdown.signal.aborted;
    if (this.running) await this.running;
    if (stale()) return null;
    const delay = this.cooldownUntil - performance.now();
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    if (stale()) return null;
    clearTimeout(this.idle);
    clearTimeout(this.decoderIdle);
    this.active = new AbortController();
    this.owner = owner;
    // The client paces normal requests. Only impose a cooldown after slow work.
    const started = performance.now();
    const stop = AbortSignal.any([
      signal,
      this.active.signal,
      this.shutdown.signal,
      AbortSignal.timeout(2000),
    ]);
    this.running = this.extract(path, second, precise, stop).catch(() => null);
    try {
      return await this.running;
    } finally {
      const elapsed = performance.now() - started;
      if (elapsed > 120)
        this.cooldownUntil = performance.now() + Math.min(250, elapsed / 2);
      this.active = undefined;
      this.running = undefined;
      if (this.decoder && !this.shutdown.signal.aborted) {
        this.decoderIdle = setTimeout(
          () => void this.stopDecoder(),
          3000,
        ).unref();
      }
      if ((this.index || this.samples.size) && !this.shutdown.signal.aborted) {
        this.idle = setTimeout(() => {
          this.clearCache();
        }, 30_000).unref();
      }
    }
  }

  private async extract(
    path: string,
    second: number,
    precise: boolean,
    signal: AbortSignal,
  ) {
    if (!isAbsolute(path)) return null;
    const ext = extname(path).toLowerCase();
    if (precise || this.index?.path !== path) await this.stopDecoder();
    signal.throwIfAborted();
    if (ext !== ".flv") {
      this.index = undefined;
      const format = formats.get(ext);
      if (!format) return null;
      if (ext === ".mkv") {
        // Reconnects may leave multiple parts until publication finishes.
        const parts = await readYoutubeParts(path);
        const part = parts
          .reverse()
          .find((item) => item.offsetMs <= second * 1000);
        if (part) {
          path = part.path;
          second -= part.offsetMs / 1000;
        }
      }
      // MPEG-TS seeks by packet timestamp, often landing between keyframes.
      // Decode a bounded preroll for precise samples so the GOP can start.
      const preroll = ext === ".ts" ? Math.min(precise ? 3 : 1.5, second) : 0;
      const seek = () =>
        jpeg(
          [
            "-protocol_whitelist",
            "file",
            "-f",
            format,
            "-ss",
            String(second - preroll),
            ...(precise ? [] : ["-noaccurate_seek", "-skip_frame", "nokey"]),
            "-i",
            path,
          ],
          precise ? preroll : 0,
          signal,
        );
      if (precise) return seek();
      // Container seeks use demuxer state tied to a specific file/segment.
      // Only share completed thumbnails from an unchanged snapshot.
      const info = await stat(path);
      const key = JSON.stringify([
        path,
        info.dev,
        info.ino,
        info.size,
        info.mtimeMs,
        info.ctimeMs,
        second,
      ]);
      return this.cached(key, seek);
    }
    if (this.index?.path !== path)
      this.index = { path, reader: new SeekIndexReader(path) };
    const index = this.index;
    const source = await openFlvClipSource(path, {
      context: index,
      signal,
    });
    if (!source) return null;
    try {
      const entry = lookupSeekEntry(
        source.index.entries,
        (second + (source.originSecond ?? 0)) * 1000,
      );
      const input = ["-f", "flv", "-i", "pipe:0"];
      if (!entry) {
        if (second > 3) return null;
        await this.stopDecoder();
        signal.throwIfAborted();
        source.tail = Math.min(source.tail, MAX_BYTES);
        return await jpeg(
          input,
          second,
          signal,
          createFlvSnapshotStream(source),
        );
      }
      signal.throwIfAborted();
      source.tail = Math.min(source.tail, entry.b + MAX_BYTES);
      const clip = await prepareFlvClipInput(
        source,
        second,
        second + 0.5,
        false,
        !precise,
      );
      if (!clip || second - clip.keyframeSecond > MAX_KEYFRAME_DISTANCE)
        return null;
      // Stream tags are rebased on video DTS. Preserve that timeline even
      // when the first audio and video presentation timestamps differ.
      const offset = precise ? Math.max(0, second - clip.baseSecond) : 0;
      const single = async () => {
        await this.stopDecoder();
        signal.throwIfAborted();
        return jpeg(["-copyts", ...input], offset, signal, clip.createStream());
      };
      const frame = clip.previewFrame;
      if (!frame) return await single();
      // Re-read and verify the selected bytes even on a growing file. An
      // append preserves the key; a replaced tag or sequence changes it.
      const key = createHash("sha256")
        .update(frame.sequence)
        .update(frame.tag)
        .digest("hex");
      return await this.cached(
        key,
        async () => (await this.decode(frame, signal)) ?? single(),
      );
    } finally {
      await source.close();
    }
  }
}
