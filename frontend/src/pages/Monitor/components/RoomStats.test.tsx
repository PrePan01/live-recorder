// @vitest-environment jsdom
import { Profiler } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import RoomStats from "./RoomStats";

// Drive the same external-store notifications synchronously under fake time.
vi.mock("../../../stores/createStore", () => ({
  scheduleStoreSubscription: (subscribe: unknown) => subscribe,
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("updates only at visible text boundaries, without changing second, minute or hour labels", () => {
  vi.useFakeTimers();
  const start = Date.parse("2026-12-01T00:00:00Z");
  vi.setSystemTime(start);
  const iso = (seconds: number) =>
    new Date(start - seconds * 1000).toISOString();
  const commit = vi.fn();
  const card = (age: number) => (
    <Profiler id="stats" onRender={commit}>
      <RoomStats
        lastCheckedAt={iso(age)}
        startedAt={iso(3600)}
        state="recording"
      />
    </Profiler>
  );
  const { container, rerender, getByText } = render(card(60));
  expect(getByText("1 分钟前")).toBeTruthy();
  expect(container.querySelector(".lr-stat__value--rolling")?.textContent).toBe(
    "1h0m",
  );
  expect(vi.getTimerCount()).toBe(1);
  commit.mockClear();
  act(() => vi.advanceTimersByTime(59000));
  expect(commit).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1000));
  expect(getByText("2 分钟前")).toBeTruthy();
  expect(
    container.querySelector(".lr-stat__value--rolling-old")?.textContent,
  ).toBe("0");
  act(() => vi.advanceTimersByTime(260));
  expect(container.querySelector(".lr-stat__value--rolling-old")).toBeNull();
  expect(container.querySelector(".lr-stat__value--rolling")?.textContent).toBe(
    "1h1m",
  );
  rerender(card(3540));
  expect(getByText("1 小时前")).toBeTruthy();
  rerender(card(86340));
  expect(getByText("1 天前")).toBeTruthy();
});

it("shares visibility observers, pauses offscreen and catches up when visible", () => {
  vi.useFakeTimers();
  const now = Date.now();
  const at = new Date(now - 9000).toISOString();
  const observed: Element[] = [];
  const disconnect = vi.fn(),
    unobserve = vi.fn();
  let visible!: (show: boolean) => void;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback) {
        visible = (show) =>
          callback(
            observed.map((target) => ({
              target,
              isIntersecting: show,
            })) as IntersectionObserverEntry[],
            this as unknown as IntersectionObserver,
          );
      }
      observe(node: Element) {
        observed.push(node);
      }
      disconnect = disconnect;
      unobserve = unobserve;
    },
  );
  const { getAllByText, unmount } = render(
    <>
      {[1, 2].map((id) => (
        <RoomStats key={id} lastCheckedAt={at} startedAt={null} state="idle" />
      ))}
    </>,
  );
  expect(getAllByText("刚刚")).toHaveLength(2);
  act(() => vi.advanceTimersByTime(1000));
  expect(getAllByText("10 秒前")).toHaveLength(2);
  act(() => visible(false));
  expect(vi.getTimerCount()).toBe(0);
  act(() => vi.advanceTimersByTime(10000));
  act(() => visible(true));
  expect(getAllByText("20 秒前")).toHaveLength(2);
  unmount();
  expect(unobserve).toHaveBeenCalledTimes(2);
  expect(disconnect).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
