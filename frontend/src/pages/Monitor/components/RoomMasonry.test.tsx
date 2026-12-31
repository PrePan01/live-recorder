// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import RoomMasonry from "./RoomMasonry";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("reuses measurements and keeps column positions across changes, appends, reorder and breakpoints", () => {
  let frame!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    frame = fn;
    return 1;
  });
  let resize!: (nodes: Element[]) => void;
  const observe = vi.fn(),
    unobserve = vi.fn(),
    disconnect = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: ResizeObserverCallback) {
        resize = (nodes) => {
          cb(
            nodes.map((target) => ({ target })) as ResizeObserverEntry[],
            this as ResizeObserver,
          );
          frame(0);
        };
      }
      observe = observe;
      unobserve = unobserve;
      disconnect = disconnect;
    },
  );
  const heights = new Map([
    ["a", 100],
    ["b", 110],
    ["c", 120],
    ["d", 140],
    ["e", 80],
  ]);
  const reads = vi
    .spyOn(HTMLElement.prototype, "offsetHeight", "get")
    .mockImplementation(function (this: HTMLElement) {
      return heights.get(this.dataset.roomId!)!;
    });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(616);
  const style = document.createElement("div").style;
  style.setProperty("--lr-masonry-columns", "2");
  vi.spyOn(window, "getComputedStyle").mockReturnValue(style);
  const view = (ids: string) => (
    <RoomMasonry>
      {[...ids].map((id) => (
        <div key={id} data-room-id={id} />
      ))}
    </RoomMasonry>
  );
  const { container, rerender, unmount } = render(view("abcd"));
  const root = container.firstElementChild as HTMLElement;
  const nodes = () => Array.from(root.children) as HTMLElement[];
  const positions = () =>
    nodes().map((n) => [parseInt(n.style.left), parseInt(n.style.top)]);
  const [a, b, c, d] = nodes();
  expect(positions()).toEqual([
    [0, 0],
    [316, 0],
    [0, 120],
    [316, 130],
  ]);
  reads.mockClear();
  rerender(view("abcd"));
  expect(reads).not.toHaveBeenCalled();
  expect(observe).toHaveBeenCalledTimes(5);
  heights.set("a", 180);
  resize([a]);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(positions()).toEqual([
    [0, 0],
    [316, 0],
    [0, 200],
    [316, 130],
  ]);
  expect(root.style.height).toBe("320px");
  heights.set("a", 120);
  heights.set("c", 130);
  resize([c, a]);
  expect(c.style.top).toBe("140px");
  expect(root.style.height).toBe("270px");
  rerender(view("abcde"));
  expect(positions()[4]).toEqual([0, 290]);
  rerender(view("dcba"));
  expect(unobserve).toHaveBeenCalledTimes(1);
  expect(positions()).toEqual([
    [0, 0],
    [316, 0],
    [316, 150],
    [0, 160],
  ]);
  style.setProperty("--lr-masonry-columns", "1");
  window.dispatchEvent(new Event("resize"));
  expect(positions()).toEqual([
    [0, 0],
    [0, 160],
    [0, 310],
    [0, 440],
  ]);
  expect(d.style.width).toBe("616px");
  expect(root.style.height).toBe("560px");
  rerender(view("a"));
  resize([c, b]);
  expect(root.style.height).toBe("120px");
  unmount();
  expect(disconnect).toHaveBeenCalledTimes(1);
});
