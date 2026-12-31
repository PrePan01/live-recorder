import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveBin } from "../utils/ffmpeg.js";
import { trackFfmpeg } from "./ffmpeg-registry.js";
import { parseM3u8 } from "./hls-playlist.js";
import { TsIntegrity, declaredBytes } from "./ts-integrity.js";
import { bridgeFromFlv } from "./flv-bridge.js";
import { compatibleFlv, type FlvJoinState, type inspectFlv } from "./flv-handoff.js";
import type { StreamInput } from "./engine.js";

const MAX_BYTES = 24 * 1024 * 1024;
const MAX_PLAYLIST = 128 * 1024;
const REPAIR_MS = 6500;
const SOURCE_MS = 4100;
const MAX_REPAIR_MS = 9000;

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
  const expected = declaredBytes(response.headers);
  if (expected !== undefined && expected !== size) throw new Error("truncated");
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

export function repairWindow(text: string, playlist: string) {
  if (!text.startsWith("#EXTM3U") || /^#EXT-X-(?:KEY|GAP|MAP|BYTERANGE|DISCONTINUITY|STREAM-INF)(?=[:\s]|$)/m.test(text))
    throw new Error("unsupported");
  const epoch = text.match(/^#EXT-X-DISCONTINUITY-SEQUENCE:([^\r\n]*)/m)?.[1] ?? "0";
  if (!/^\d+$/.test(epoch) || !Number.isSafeInteger(Number(epoch))) throw new Error("sequence");
  const seq = Number(text.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/m)?.[1]);
  if (!Number.isSafeInteger(seq)) throw new Error("sequence");
  const base = new URL(playlist);
  const { segments, durations } = parseM3u8(text, playlist);
  const items = segments.map((line, i) => {
    const url = new URL(line);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        (url.origin !== base.origin && !(base.hostname.endsWith(".bilivideo.com") &&
          url.hostname.endsWith(".bilivideo.com") && !url.port))) throw new Error("origin");
    return { seq: seq + i, url: url.href, duration: durations[i] };
  }).slice(-4);
  return { epoch, items };
}

// A retry never publishes partial bytes. Only transient transport or packet
// failures are retried. Respect rate limits and the shared recovery deadline.
async function fetchSegment(fetcher: typeof fetch, url: string, input: StreamInput,
  signal: AbortSignal, limit: number, duration?: number): Promise<Buffer> {
  for (let attempt = 0; ; attempt++) {
    try {
      const data = await read(fetcher, url, input.headers, signal, limit);
      const integrity = new TsIntegrity();
      integrity.push(data);
      if (!integrity.complete(duration)) throw new Error("truncated");
      return data;
    } catch (error) {
      const reason = (error as Error).message;
      if (signal.aborted || attempt || reason === "size" || (/^4\d\d$/.test(reason) && reason !== "408")) throw error;
      await sleep(100, undefined, { signal });
    }
  }
}

async function loadWindow(fetcher: typeof fetch, input: StreamInput, url: string, signal: AbortSignal) {
  const text = await read(fetcher, url, input.headers, signal, MAX_PLAYLIST);
  signal.throwIfAborted();
  return repairWindow(text.toString(), url);
}

// Adapters supply signed playlists for the selected rendition. Only race
// distinct playlists. Never fetch TS bodies in parallel or mix CDN sequences.
async function selectWindow(fetcher: typeof fetch, input: StreamInput,
  playlists: readonly string[], signal: AbortSignal) {
  const [primary, backup] = playlists;
  if (!primary) throw new Error("empty");
  if (!backup) return { window: await loadWindow(fetcher, input, primary, signal), urls: [primary] };

  const stop = new AbortController();
  const probe = AbortSignal.any([signal, stop.signal]);
  const request = async (url: string) => {
    try {
      const window = await loadWindow(fetcher, input, url, probe);
      if (!window.items.length) throw new Error("empty");
      return { url, window };
    } catch (error) {
      // Cancellation and throttling are terminal for both probes.
      probe.throwIfAborted();
      if (error instanceof Error && error.message === "429") throw error;
      return { url, error };
    }
  };
  try {
    const first = request(primary);
    const early = await Promise.race([first, sleep(250, undefined, { signal: probe })]);
    if (early?.window) return { window: early.window, urls: [primary, backup] };

    const second = request(backup);
    const result = early ?? await Promise.race([first, second]);
    const other = result.url === primary ? backup : primary;
    if (result.window) return { window: result.window, urls: [result.url, other] };
    // A failed playlist must not disqualify a slower, usable one.
    const remaining = await (other === primary ? first : second);
    if (!remaining.window) throw remaining.error;
    return { window: remaining.window, urls: [remaining.url] };
  } finally {
    stop.abort();
  }
}

/** Retain the oldest segment while the live edge catches up to the right anchor.
 * One segment source at a time, one short-lived process, no background polling. */
export async function repairHls(input: StreamInput, old: FlvJoinState,
  next: Awaited<ReturnType<typeof inspectFlv>>, fetcher: typeof fetch, parent: AbortSignal) {
  if (!input.recoveryPlaylists?.length || !old.avcSets || !next.firstAudio ||
      !old.lastAudio || !compatibleFlv(old, next.state)) return;
  const controller = new AbortController();
  const started = performance.now();
  const expire = () => controller.abort();
  let timer = setTimeout(expire, REPAIR_MS);
  const signal = AbortSignal.any([parent, controller.signal]);
  let reason = "no_match";
  let measured: { missingMs: number } | undefined;
  try {
    const adaptive = input.recoveryPlaylistMode !== "sequential";
    const candidates = [...new Set(input.recoveryPlaylists)].slice(0, 2);
    const { urls, window: firstWindow } = adaptive
      ? await selectWindow(fetcher, input, candidates, signal)
      : { urls: candidates, window: undefined };
    // Reserve media time only after a usable window. Neither switching CDN
    // nor polling again resets the shared deadline.
    const elapsed = performance.now() - started;
    if (firstWindow?.items.length && elapsed + SOURCE_MS > REPAIR_MS) {
      clearTimeout(timer);
      timer = setTimeout(expire, Math.min(SOURCE_MS, MAX_REPAIR_MS - elapsed));
    }
    for (const [index, url] of urls.entries()) {
      // A different CDN has a different sequence space. Discard all prior
      // bytes and prove both anchors again. Reserve time for the second host.
      const canSwitch = index === 0 && urls.length > 1;
      const source = canSwitch ? AbortSignal.any([signal, AbortSignal.timeout(SOURCE_MS)]) : signal;
      const parts: Buffer[] = [];
      let last: number | undefined, epoch: string | undefined, bytes = 0;
      try {
        let refresh = false;
        for (let round = 0; round < 6; round++) {
          if (round && !refresh) await sleep(850, undefined, { signal: source });
          refresh = false;
          const initial = index === 0 && round === 0;
          const request = initial && canSwitch && !adaptive
            ? AbortSignal.any([source, AbortSignal.timeout(1800)]) : source;
          const window = initial && firstWindow ? firstWindow : await loadWindow(fetcher, input, url, request);
          const previous = last;
          if (epoch !== undefined && epoch !== window.epoch) throw new Error("sequence");
          epoch = window.epoch;
          for (const item of window.items) {
            if (last !== undefined && item.seq <= last) continue;
            if (last !== undefined && item.seq !== last + 1) throw new Error("skipped");
            if (parts.length >= 6) throw new Error("size");
            let ts: Buffer;
            try {
              ts = await fetchSegment(fetcher, item.url, input, source, MAX_BYTES - bytes, item.duration);
            } catch (error) {
              // An expired prefix can precede the interval we need. Keep a
              // contiguous suffix and let the normal two-anchor proof decide.
              // Never skip a hole once we have accepted the first TS.
              if (!adaptive || last !== undefined || !(error instanceof Error) ||
                  (error.message !== "404" && error.message !== "410")) throw error;
              refresh = round === 0;
              continue;
            }
            parts.push(ts);
            bytes += ts.length;
            last = item.seq;
          }
          if (last === undefined && canSwitch && !refresh) throw new Error("empty");
          if (last === previous) continue;
          const patch = bridgeFromFlv(old, next, await remux(parts, source));
          if (patch && "alignment" in patch) return patch;
          if (patch) {
            measured = patch;
            break;
          }
        }
      } catch (error) {
        if (parent.aborted) return;
        reason = source.aborted ? "timeout" : (error as Error).message;
        if (signal.aborted || reason === "429") break;
      }
    }
  } catch (error) {
    if (parent.aborted) return;
    reason = signal.aborted ? "timeout" : (error as Error).message;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  if (measured) return measured;
  console.log(`[recording-hls-repair] skipped=${/^(no_match|timeout|remux|size|unsupported|sequence|skipped|truncated|origin|\d{3})$/.test(reason) ? reason : "fetch"}`);
}
