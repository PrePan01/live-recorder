// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { usePageChange } from "./usePageChange";

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(reduced = false) {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  const change = vi.fn();
  const view = renderHook(
    ({ scope, loading, rows }) => usePageChange(change, {
      items: rows, current: 1, pageSize: 20, total: 80,
    }, { scope, loading }),
    { initialProps: { scope: "all", loading: false, rows: "first" } },
  );
  const content = document.body.appendChild(document.createElement("main"));
  content.className = "lr-app-content";
  content.scrollTop = 2000;
  const click = (page: number, size = 20) =>
    act(() => view.result.current.pagination.onChange(page, size));
  const tick = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  return { ...view, content, change, click, tick };
}

it("starts loading immediately but holds a fast result until reaching the top", () => {
  const { result, content, change, click, tick, rerender } = setup();
  click(4);
  expect(change).toHaveBeenCalledExactlyOnceWith(4, 20);
  rerender({ scope: "all", loading: false, rows: "short" });
  tick(96);
  expect(content.scrollTop).toBeGreaterThan(0);
  expect(content.scrollTop).toBeLessThan(2000);
  expect(result.current.visible).toBe("first");
  tick(200);
  expect(content.scrollTop).toBe(0);
  expect(result.current.visible).toBe("short");
  expect(change).toHaveBeenCalledTimes(1);
});

it("holds rows for a slow response and only shows loading at the top", () => {
  const { result, click, tick, rerender, content } = setup();
  click(2);
  rerender({ scope: "all", loading: true, rows: "" });
  tick(180);
  expect(result.current.spinner.spinning).toBe(false);
  tick(120);
  expect(content.scrollTop).toBe(0);
  expect(result.current).toMatchObject({ visible: "first", spinner: { spinning: true } });
  rerender({ scope: "all", loading: false, rows: "second" });
  expect(result.current).toMatchObject({ visible: "second", pending: false });
});

it("restarts the animation on a second request without exposing intermediate rows", () => {
  const { result, click, tick, rerender, change } = setup();
  click(2);
  tick(96);
  rerender({ scope: "all", loading: false, rows: "second" });
  click(3, 50);
  expect(change).toHaveBeenLastCalledWith(3, 50);
  rerender({ scope: "all", loading: false, rows: "third" });
  tick(170);
  expect(result.current.visible).toBe("first");
  tick(120);
  expect(result.current.visible).toBe("third");
});

it("stops scrolling when filters change or the list unmounts", () => {
  const { result, content, click, tick, rerender, unmount } = setup();
  click(2);
  rerender({ scope: "new", loading: false, rows: "filtered" });
  tick(300);
  expect(result.current.visible).toBe("filtered");
  expect(content.scrollTop).toBe(2000);
  click(3);
  unmount();
  tick(300);
  expect(content.scrollTop).toBe(2000);
});

it("skips animation with reduced motion", () => {
  const { result, content, change, click } = setup(true);
  click(2);
  expect(content.scrollTop).toBe(0);
  expect(result.current.pending).toBe(false);
  expect(change).toHaveBeenCalledExactlyOnceWith(2, 20);
});

it("does not retain rows for filters, even if the new request starts one render later", () => {
  const { result, click, rerender } = setup();
  click(2);
  rerender({ scope: "room", loading: false, rows: "first" });
  rerender({ scope: "room", loading: true, rows: "" });
  expect(result.current.visible).toBe("");
  rerender({ scope: "room", loading: false, rows: "third" });
  rerender({ scope: "room", loading: true, rows: "" });
  expect(result.current.visible).toBe("");
});

it("holds the whole page when resizing at the top, then releases on an empty response", () => {
  const content = document.body.appendChild(document.createElement("main"));
  content.className = "lr-app-content";
  const original = { items: ["a"], current: 3, pageSize: 20, total: 65 };
  const next = { items: [], current: 3, pageSize: 10, total: 0 };
  const view = renderHook(({ page, loading }) => usePageChange(vi.fn(), page, { loading }),
    { initialProps: { page: original, loading: false } });
  act(() => {
    view.result.current.pagination.onChange(3, 10);
    view.rerender({ page: next, loading: true });
  });
  expect(view.result.current).toMatchObject({
    visible: ["a"],
    pagination: { current: 3, pageSize: 20, total: 65 },
    spinner: { spinning: true, delay: 150 },
  });
  view.rerender({ page: next, loading: false });
  expect(view.result.current).toMatchObject({
    visible: [], pending: false, pagination: { pageSize: 10, total: 0 },
  });
});

it("does not mirror live updates into state or rerender on new array references", () => {
  let renders = 0;
  const view = renderHook((id: number) => {
    renders++;
    return usePageChange(vi.fn(), { items: [id], current: 1, pageSize: 20, total: 1 });
  }, { initialProps: 0 });
  for (let id = 1; id <= 20; id++) {
    view.rerender(id);
    expect(view.result.current.visible).toEqual([id]);
  }
  expect(renders).toBe(21);
});

it("releases only the page size input to avoid WebKit scrolling it back into view", () => {
  const { content, click } = setup();
  const search = content.appendChild(document.createElement("input"));
  search.focus();
  click(2);
  expect(document.activeElement).toBe(search);
  const pager = content.appendChild(document.createElement("div"));
  pager.className = "ant-pagination";
  const size = pager.appendChild(document.createElement("input"));
  size.focus();
  click(2, 10);
  expect(document.activeElement).not.toBe(size);
});
