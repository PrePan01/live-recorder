import { useLayoutEffect, useRef } from "react";
import { EndpointResolver } from "../../api/endpoint";

const FIRST_SAMPLE_MS = 40;
const SAMPLE_INTERVAL_MS = 60;
const REFINE_MS = 200;
// Allow the decoder its 2 s limit plus time for the local HTTP transport.
const REQUEST_TIMEOUT_MS = 3000;

class Frames {
  private items = new Map<string, Blob>();
  private bytes = 0;

  get(key: string) {
    const blob = this.items.get(key);
    if (blob) {
      this.items.delete(key);
      this.items.set(key, blob);
    }
    return blob;
  }

  remove(key: string) {
    this.bytes -= this.items.get(key)?.size ?? 0;
    this.items.delete(key);
  }

  add(key: string, blob: Blob) {
    this.remove(key);
    this.bytes += blob.size;
    this.items.set(key, blob);
    while (this.bytes > 20 * 1024 * 1024 || this.items.size > 512) {
      this.remove(this.items.keys().next().value!);
    }
  }
}

type Target = { second: number; sampled: boolean; settled: boolean };

// Only the latest pointer position waits behind the running request. A slow
// sample can still paint during motion, but never over a cache hit or a settled target.
function createSampler(id: string, show: (image?: Blob) => void) {
  const cache = new Frames();
  const viewer = Array.from(crypto.getRandomValues(new Uint32Array(4))).join(
    "-",
  );
  const base = () =>
    EndpointResolver.base + "/recordings/" + encodeURIComponent(id);
  let warm = false;
  let last: { tag: string; blob: Blob } | undefined;
  let current: Target | undefined;
  let active: AbortController | undefined;
  let nextStart = 0;
  let sampleTimer: number | undefined;
  let refineTimer: number | undefined;

  function schedule() {
    if (active || !current || (current.sampled && !current.settled)) return;
    const delay = nextStart - performance.now();
    if (delay > 0) {
      if (sampleTimer === undefined) {
        sampleTimer = window.setTimeout(() => {
          sampleTimer = undefined;
          schedule();
        }, Math.ceil(delay));
      }
      return;
    }
    void load(current);
  }

  async function load(target: Target) {
    const { second, settled: precise } = target;
    target.sampled = true;
    const controller = new AbortController();
    active = controller;
    const timeout = window.setTimeout(
      () => controller.abort(),
      REQUEST_TIMEOUT_MS,
    );
    // Absorb small timer jitter without catching up after a slow response
    // or a pause. Keep at most one request active.
    const now = performance.now();
    const drift = now - nextStart;
    const correction = drift < 16 ? Math.min(drift, 8) : 0;
    nextStart = now + SAMPLE_INTERVAL_MS - correction;
    try {
      const url =
        base() +
        "/frame?second=" +
        second +
        "&precise=" +
        Number(precise) +
        "&viewer=" +
        viewer;
      const response = await fetch(url, { signal: controller.signal });
      if (
        response.status !== 200 ||
        !response.headers.get("content-type")?.startsWith("image/jpeg")
      )
        return;
      if (controller.signal.aborted) return;
      warm = response.headers.get("X-Preview-Session") === "active";
      const tag = response.headers.get("ETag");
      let blob = await response.blob();
      if (controller.signal.aborted || !blob.size) return;
      // Adjacent positions often resolve to the same keyframe.
      if (tag && last?.tag === tag) blob = last.blob;
      else last = tag ? { tag, blob } : undefined;
      const fast = String(second);
      if (precise) cache.remove(fast);
      cache.add(precise ? fast + ":exact" : fast, blob);
      if (current?.second === second) {
        current.sampled = true;
        if (precise) {
          window.clearTimeout(refineTimer);
          current = undefined;
        }
        show(blob);
      } else if (current && !precise && !current.sampled && !current.settled) {
        show(blob);
      }
    } catch {
      // A missing frame must not interrupt playback or block the next sample.
    } finally {
      window.clearTimeout(timeout);
      if (active === controller) {
        active = undefined;
        if (precise && current === target) current = undefined;
        schedule();
      }
    }
  }

  function stop() {
    window.clearTimeout(sampleTimer);
    window.clearTimeout(refineTimer);
    sampleTimer = undefined;
    current = undefined;
    active?.abort();
    active = undefined;
    nextStart = 0;
    show();
  }

  function move(second: number | undefined) {
    if (second == null) return stop();
    window.clearTimeout(refineTimer);
    const exact = cache.get(second + ":exact");
    const hit = exact ?? cache.get(String(second));
    if (hit) show(hit);
    if (exact) {
      current = undefined;
      return;
    }
    const target: Target = { second, sampled: !!hit, settled: false };
    current = target;
    if (!nextStart) nextStart = performance.now() + FIRST_SAMPLE_MS;
    refineTimer = window.setTimeout(() => {
      target.settled = true;
      if (!cache.get(String(second))) show();
      schedule();
    }, REFINE_MS);
    schedule();
  }
  function dispose() {
    stop();
    if (warm) {
      void fetch(base() + "/frame-release?viewer=" + viewer, {
        method: "POST",
        keepalive: true,
      }).catch(() => undefined);
    }
  }
  return { move, dispose };
}

export function useFramePreview(id: string, second: number | undefined) {
  const ref = useRef<HTMLImageElement>(null);
  const sampler = useRef<ReturnType<typeof createSampler> | null>(null);
  useLayoutEffect(() => {
    let url: string | undefined;
    let displayed: Blob | undefined;
    const session = createSampler(id, (blob) => {
      if (blob && blob === displayed) return;
      displayed = blob;
      if (url) URL.revokeObjectURL(url);
      url = undefined;
      const image = ref.current;
      if (!image) return;
      image.hidden = !blob;
      if (blob) {
        url = URL.createObjectURL(blob);
        image.src = url;
      } else image.removeAttribute("src");
    });
    sampler.current = session;
    return () => {
      session.dispose();
      sampler.current = null;
    };
  }, [id]);
  useLayoutEffect(() => sampler.current?.move(second), [id, second]);
  return ref;
}
