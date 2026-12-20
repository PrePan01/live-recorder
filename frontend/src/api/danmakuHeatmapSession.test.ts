import { afterEach, expect, it, vi } from "vitest";
import { notifyDanmakuSaved } from "./danmakuListSession";
import { createHeatmapSession } from "./danmakuHeatmapSession";
import type { HeatmapPage } from "./danmaku";

afterEach(() => vi.useRealTimers());

it("coalesces saves during the first fetch, isolates recordings and discards stale replies", async () => {
  vi.useFakeTimers();
  let resolve!: (result: HeatmapPage) => void;
  const fetch = vi.fn(() => new Promise<HeatmapPage>(done => { resolve = done; }));
  const publish = vi.fn();
  const session = createHeatmapSession("a", true, publish, fetch);
  notifyDanmakuSaved("a");
  notifyDanmakuSaved("a");
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetch).toHaveBeenCalledTimes(1);
  resolve({ reset: true, version: "first", counts: [[1, 4]] });
  await vi.advanceTimersByTimeAsync(600);
  expect(fetch).toHaveBeenLastCalledWith("a", "first", expect.any(AbortSignal));
  resolve({ reset: false, version: "second", counts: [[1, 5]] });
  notifyDanmakuSaved("b");
  await vi.advanceTimersByTimeAsync(600);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(publish.mock.calls[1]![0].at(1)).toBe(5);
  session.refresh();
  await vi.advanceTimersByTimeAsync(600);
  session.close();
  resolve({ reset: true, version: "old", counts: [[1, 9]] });
  notifyDanmakuSaved("a");
  await vi.advanceTimersByTimeAsync(5000);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("loads history once and ignores live notifications", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => ({ reset: true, version: "a", counts: [] }));
  const session = createHeatmapSession("a", false, vi.fn(), fetch);
  notifyDanmakuSaved("a");
  await vi.advanceTimersByTimeAsync(20000);
  expect(fetch).toHaveBeenCalledTimes(1);
  session.close();
});

it("refreshes the temporary heatmap without a save event and stops when hidden", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => ({ reset: true, version: "v", counts: [] }));
  const session = createHeatmapSession("rec", true, vi.fn(), fetch, "lease");
  await vi.advanceTimersByTimeAsync(2100);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenLastCalledWith("rec", "v", expect.any(AbortSignal), "lease");
  session.close();
  await vi.advanceTimersByTimeAsync(10000);
  expect(fetch).toHaveBeenCalledTimes(2);
});
