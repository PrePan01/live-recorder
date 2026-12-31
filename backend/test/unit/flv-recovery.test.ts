import { expect, it, vi } from "vitest";
import { selectFlv } from "../../src/recorder/flv-recovery.js";

it("keeps the full deadline for both parallel probes when no third URL is queued", async () => {
  vi.useFakeTimers();
  try {
    const active = new Map<string, AbortSignal>();
    const result = selectFlv(["a", "b"], { keyframes: [] }, new AbortController().signal,
      async (url, controller) => {
        if (url === "b") throw new Error("unavailable");
        active.set(url, controller.signal);
        return new Promise<Response>((_, reject) =>
          controller.signal.addEventListener("abort", () => reject(controller.signal.reason)));
      }, 6000, false).catch(error => error);
    await vi.advanceTimersByTimeAsync(5000);
    expect(active.get("a")?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toMatchObject({ details: { trigger: "request_timeout" } });
  } finally {
    vi.useRealTimers();
  }
});

it("reserves one slot for a queued third URL without shortening the primary deadline", async () => {
  vi.useFakeTimers();
  try {
    const active = new Set<string>();
    const result = selectFlv(["a", "b", "c"], { keyframes: [] }, new AbortController().signal,
      async (url, controller) => {
        active.add(url);
        return new Promise<Response>((_, reject) => controller.signal.addEventListener("abort", () => {
          active.delete(url);
          reject(controller.signal.reason);
        }));
      }, 6000, false).catch(error => error);
    expect([...active]).toEqual(["a", "b"]);
    await vi.advanceTimersByTimeAsync(4000);
    expect([...active]).toEqual(["a", "c"]);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await result).toMatchObject({ details: { trigger: "request_timeout" } });
    expect(active.size).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
