import { AppError } from "../types/error.js";
import type { MediaRecovery } from "./engine.js";
import { flvTagTimestamp, inspectFlv, mediaHost, type FlvJoinState } from "./flv-handoff.js";
import { sameVideoFraming } from "./flv-config.js";

type Probe = Awaited<ReturnType<typeof inspectFlv>>;
export interface Candidate {
  url: string;
  probe: Probe;
  close(): void;
}
export type OpenFlv = (url: string, controller: AbortController) => Promise<Response>;

export function measureJoin(state: FlvJoinState, probe: Probe, elapsed: number): MediaRecovery {
  const tail = state.videoTail;
  if (tail && probe.firstVideo) {
    const first = flvTagTimestamp(probe.firstVideo, 0);
    const aligned = probe.alignment;
    const offset = aligned?.offsetMs ?? probe.audioOffsetMs;
    const delta = offset !== undefined ? first + offset - tail.timestamp
      : state.rawVideoMs === undefined ? NaN : first - state.rawVideoMs;
    // An independently rebased CDN clock is not evidence of a gap.
    if ((offset !== undefined && (tail.frameMs || aligned)) || (state.rawVideoMs !== undefined && state.rawVideoMs > 60_000 &&
        delta > 0 && delta <= elapsed + 1500 && tail.frameMs)) {
      const gap = delta - (tail.frameMs ?? delta);
      return { method: aligned ? "overlap" : offset !== undefined ? "audio_clock" : "source_clock", missingMs: gap > 2 ? gap : 0 };
    }
  }
  return { method: "unverified", missingMs: null };
}

/** Race a bounded number of readers. No attempt may mutate the active join
 * state or open a writer. Prefer a proven overlap over the first HTTP 200. */
export async function selectFlv(urls: string[], state: FlvJoinState, parent: AbortSignal,
  open: OpenFlv, timeoutMs: number, history: boolean, observe?: (n: number) => void) {
  parent.throwIfAborted();
  const attempts = new Map<string, AbortController>();
  const tasks = new Map<string, Promise<{ url: string; candidate?: Candidate; error?: unknown }>>();
  const started = performance.now();
  let winner: Candidate | undefined, fallback: Candidate | undefined;
  let wait: ReturnType<typeof setTimeout> | undefined;
  let grace: Promise<undefined> | undefined;
  let failure: unknown;
  const stop = () => { for (const ctl of attempts.values()) ctl.abort(parent.reason); };
  parent.addEventListener("abort", stop, { once: true });
  for (const url of [...new Set(urls)].slice(0, 2)) {
    const controller = new AbortController();
    attempts.set(url, controller);
    const timer = setTimeout(() => controller.abort(new AppError("NETWORK_UNAVAILABLE", "等待备用线路媒体超时", {
      retryable: true, details: { trigger: "request_timeout" },
    })), timeoutMs);
    tasks.set(url, (async () => {
      try {
        const response = await open(url, controller);
        if (!state.videoTail) throw new AppError("NETWORK_UNAVAILABLE", "没有可用的录制衔接点", { retryable: true });
        const probe = await inspectFlv(response.body!, controller.signal, {
          state, endTimestampMs: state.videoTail.timestamp,
        }, observe, history || !!state.audioHistory);
        if (state.video && probe.state.video && !sameVideoFraming(state.video, probe.state.video)) {
          void probe.replay.cancel().catch(() => {});
          throw new AppError("NETWORK_UNAVAILABLE", "直播线路编码已改变", {
            retryable: true, details: { trigger: "incompatible_video_codec" },
          });
        }
        const close = () => {
          controller.abort();
          if (!probe.replay.locked) void probe.replay.cancel().catch(() => {});
        };
        controller.signal.addEventListener("abort", () => {
          if (!probe.replay.locked) void probe.replay.cancel().catch(() => {});
        }, { once: true });
        if (controller.signal.aborted) { close(); controller.signal.throwIfAborted(); }
        return { url, candidate: { url, probe, close } };
      } catch (error) {
        return { url, error: controller.signal.reason ?? error };
      } finally {
        clearTimeout(timer);
      }
    })());
  }
  try {
    while (tasks.size) {
      const result = await Promise.race([...tasks.values(), ...(grace ? [grace] : [])]);
      parent.throwIfAborted();
      if (!result) break;
      tasks.delete(result.url);
      const choice = result.candidate;
      if (!choice) {
        failure = result.error;
        if (failure instanceof AppError && failure.details?.httpStatus === 429) throw failure;
        continue;
      }
      const score = measureJoin(state, choice.probe, performance.now() - started);
      console.log(`[recording-probe] host=${mediaHost(choice.url)} method=${score.method} elapsedMs=${Math.round(performance.now() - started)}`);
      if (score.method === "overlap" && score.missingMs === 0) {
        winner = choice;
        return winner;
      }
      if (!fallback || (score.missingMs ?? Infinity) <
          (measureJoin(state, fallback.probe, performance.now() - started).missingMs ?? Infinity))
        fallback = choice;
      grace ??= new Promise(resolve => { wait = setTimeout(() => resolve(undefined), 900); });
    }
    if (!fallback) throw failure ?? new AppError("NETWORK_UNAVAILABLE", "没有可接续的直播线路", { retryable: true });
    winner = fallback;
    return winner;
  } finally {
    clearTimeout(wait);
    parent.removeEventListener("abort", stop);
    for (const [url, controller] of attempts) if (winner?.url !== url) controller.abort();
  }
}

/** One speculative probe per stall. Progress on the primary always wins
 * until a usable replacement is ready and a read is still pending. */
export class EarlyProbe {
  ready: Candidate | undefined;
  private active: AbortController | undefined;
  private attempted = false;
  private waiting = false;
  constructor(private readonly start: (signal: AbortSignal) => Promise<Candidate>) {}

  begin() { this.waiting = true; }
  pause() { this.waiting = false; }

  stalled(cancel: () => void) {
    if (this.attempted) return;
    this.attempted = true;
    const request = this.active = new AbortController();
    void this.start(request.signal).then(choice => {
      if (request.signal.aborted || !this.waiting) { choice.close(); return; }
      this.ready = choice;
      cancel();
    }, () => { /* Keep reading the primary under its existing hard deadline. */ });
  }

  progress() {
    this.active?.abort();
    this.active = undefined;
    this.attempted = false;
  }
}
