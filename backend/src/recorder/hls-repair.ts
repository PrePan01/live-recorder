import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveBin } from "../utils/ffmpeg.js";
import { trackFfmpeg } from "./ffmpeg-registry.js";
import { bridgeFromFlv } from "./flv-bridge.js";
import { compatibleFlv, type FlvJoinState, type inspectFlv } from "./flv-handoff.js";
import type { StreamInput } from "./engine.js";

const MAX_BYTES = 24 * 1024 * 1024;
const MAX_PLAYLIST = 128 * 1024;

async function read(fetcher: typeof fetch, url: string, headers: StreamInput["headers"],
  signal: AbortSignal, limit: number): Promise<Buffer> {
  signal.throwIfAborted();
  const response = await fetcher(url, { signal, redirect: "error", ...(headers ? { headers } : {}) });
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error(String(response.status));
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error("size");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size);
}

// FFmpeg gets only the bounded TS bytes, never signed URLs or untrusted playlists.
function remux(parts: Buffer[], signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(resolveBin("ffmpeg"), [
      "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "pipe",
      "-f", "mpegts", "-i", "pipe:0", "-map", "0:v:0", "-map", "0:a:0",
      "-c", "copy", "-bsf:v", "filter_units=remove_types=9", "-bsf:a", "aac_adtstoasc",
      "-f", "flv", "pipe:1",
    ], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    const unregister = trackFfmpeg(child);
    const stop = () => { child.kill("SIGKILL"); };
    signal.addEventListener("abort", stop, { once: true });
    const output: Buffer[] = [];
    let length = 0;
    child.once("error", reject);
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    child.stdout.on("data", (buf: Buffer) => {
      length += buf.length;
      if (length > MAX_BYTES) stop();
      else output.push(buf);
    });
    child.once("close", code => {
      signal.removeEventListener("abort", stop);
      unregister();
      if (code !== 0 || signal.aborted || length > MAX_BYTES) reject(new Error("remux"));
      else resolve(Buffer.concat(output, length));
    });
    for (const part of parts) child.stdin.write(part);
    child.stdin.end();
  });
}

function segments(text: string, playlist: string) {
  if (!text.startsWith("#EXTM3U") || /^#EXT-X-(?:KEY|GAP|MAP|BYTERANGE|DISCONTINUITY|STREAM-INF)/m.test(text))
    throw new Error("unsupported");
  const seq = Number(text.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m)?.[1]);
  if (!Number.isSafeInteger(seq)) throw new Error("sequence");
  const base = new URL(playlist);
  return text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"))
    .map((line, i) => {
      const url = new URL(line, base);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
          (url.origin !== base.origin && !(base.hostname.endsWith(".bilivideo.com") &&
            url.hostname.endsWith(".bilivideo.com") && !url.port))) throw new Error("origin");
      return { seq: seq + i, url: url.href };
    }).slice(-4);
}

/** Retain the oldest segment while the live edge catches up to the right anchor.
 * One playlist at a time, one short-lived process, no background polling. */
export async function repairHls(input: StreamInput, old: FlvJoinState,
  next: Awaited<ReturnType<typeof inspectFlv>>, fetcher: typeof fetch, parent: AbortSignal) {
  if (!input.recoveryPlaylists?.length || !old.avcSets || !next.firstAudio ||
      !old.lastAudio || !compatibleFlv(old, next.state)) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);
  const signal = AbortSignal.any([parent, controller.signal]);
  let reason = "no_match";
  try {
    for (const [index, url] of input.recoveryPlaylists.slice(0, 2).entries()) {
      const parts: Buffer[] = [];
      let last: number | undefined, bytes = 0;
      try {
        for (let round = 0; round < 6; round++) {
          if (round) await sleep(850, undefined, { signal });
          // Reserve time for the second host if the first playlist hangs.
          // Once TS data arrives, keep polling that same sequence space.
          const maySwitch = index === 0 && input.recoveryPlaylists.length > 1 && !parts.length;
          const request = maySwitch ? AbortSignal.any([signal, AbortSignal.timeout(1800)]) : signal;
          const text = await read(fetcher, url, input.headers, request, MAX_PLAYLIST);
          const previous = last;
          for (const item of segments(text.toString(), url)) {
            if (last !== undefined && item.seq <= last) continue;
            if (last !== undefined && item.seq !== last + 1) throw new Error("skipped");
            if (parts.length >= 6) return;
            const ts = await read(fetcher, item.url, input.headers, signal, MAX_BYTES - bytes);
            if (!ts.length || ts[0] !== 0x47 || ts.length % 188) throw new Error("truncated");
            parts.push(ts);
            bytes += ts.length;
            last = item.seq;
          }
          if (last === previous && maySwitch) throw new Error("empty");
          if (last === previous) continue;
          const patch = bridgeFromFlv(old, next, await remux(parts, signal));
          if (patch) return patch;
        }
        break;
      } catch (error) {
        reason = signal.aborted ? "timeout" : (error as Error).message;
        if (signal.aborted || reason === "429" || parts.length) break;
      }
    }
    console.log(`[recording-hls-repair] skipped=${/^(no_match|timeout|remux|size|unsupported|sequence|skipped|truncated|origin|\d{3})$/.test(reason) ? reason : "fetch"}`);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
