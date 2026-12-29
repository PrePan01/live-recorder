// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FramePreview } from "./FramePreview";

const request = vi.fn<typeof fetch>();
const revoke = vi.fn();
const jpeg = () =>
  new Response(new Blob(["jpeg"]), {
    headers: { "Content-Type": "image/jpeg" },
  });
const tick = async (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const img = () =>
  document.querySelector<HTMLImageElement>(".lr-frame-preview img");
function mount(end = 60) {
  const bar = document.createElement("div");
  document.body.appendChild(bar);
  Object.defineProperties(bar, {
    clientWidth: { value: 600 },
    offsetWidth: { value: 600 },
  });
  bar.getBoundingClientRect = () => new DOMRect(0, 300, 600, 18);
  const props = {
    rail: { current: bar },
    id: "test",
    heatmapVisible: false,
    end,
    duration: 60,
    zoom: 1,
    scrollLeft: 0,
    dragSecond: null,
  };
  const view = render(<FramePreview {...props} />);
  return {
    bar,
    move: (x: number) =>
      fireEvent(bar, new MouseEvent("pointermove", { clientX: x })),
    leave: () => fireEvent.pointerLeave(bar),
    drag: (value: number | null) =>
      view.rerender(<FramePreview {...props} dragSecond={value} />),
    scroll: (offset: number) => {
      bar.getBoundingClientRect = () => new DOMRect(-offset, 300, 600, 18);
      view.rerender(<FramePreview {...props} scrollLeft={offset} />);
    },
    heatmap: (heatmapVisible: boolean) =>
      view.rerender(
        <FramePreview {...props} heatmapVisible={heatmapVisible} />,
      ),
    unmount: view.unmount,
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  request.mockReset().mockImplementation(async () => jpeg());
  vi.stubGlobal("fetch", request);
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = () => "blob:frame";
      static revokeObjectURL = revoke;
    },
  );
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("refines a hover, reuses exact frames and cleans URLs on leave", async () => {
  const track = mount();
  track.move(30);
  expect(document.body.textContent).toContain("00:03");
  await tick(39);
  expect(request).not.toHaveBeenCalled();
  await tick(1);
  expect(request.mock.calls[0][0]).toContain("second=3&precise=0");
  expect(img()?.hidden).toBe(false);
  await tick(159);
  expect(request).toHaveBeenCalledTimes(1);
  await tick(1);
  expect(request.mock.calls[1][0]).toContain("second=3&precise=1");
  track.leave();
  expect(img()).toBeNull();
  expect(revoke).toHaveBeenCalledTimes(2);
  track.move(30);
  expect(img()?.hidden).toBe(false);
  await tick(500);
  expect(request).toHaveBeenCalledTimes(2);
});

it("ignores future positions, uses the dragged handle value and falls back to time", async () => {
  request.mockImplementation(async () => new Response(null, { status: 204 }));
  const track = mount(40);
  track.move(450);
  await tick(450);
  expect(request).not.toHaveBeenCalled();
  track.drag(25);
  await tick(320);
  expect(request.mock.calls.at(-1)?.[0]).toContain("second=25&precise=1");
  expect(document.body.textContent).toContain("00:25");
  expect(img()?.hidden).toBe(true);
  track.drag(null);
  expect(img()).toBeNull();
});

function pendingRequest() {
  let resolve!: (response: Response) => void;
  request.mockImplementationOnce(
    () =>
      new Promise<Response>((done) => {
        resolve = done;
      }),
  );
  return () => resolve(jpeg());
}

it("keeps a slow request alive, then samples only the newest waiting position", async () => {
  const first = pendingRequest();
  const second = pendingRequest();
  const track = mount();
  for (let i = 0; i < 25; i++) {
    track.move(i * 10);
    await tick(10);
  }
  await tick(17);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(false);
  first();
  await tick(0);
  expect(img()?.hidden).toBe(false);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1][0]).toContain("second=24&precise=0");
  track.unmount();
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  second();
  await tick(500);
  expect(request).toHaveBeenCalledTimes(2);
  expect(revoke).toHaveBeenCalledTimes(1);
});

it("paces fast responses at 60ms, including a burst of pointer moves", async () => {
  const track = mount();
  track.move(10);
  await tick(40);
  track.move(20);
  await tick(20);
  track.move(30);
  await tick(39);
  expect(request).toHaveBeenCalledTimes(1);
  await tick(1);
  expect(request.mock.calls[1][0]).toContain("second=3&precise=0");
});

it("skips a queued quick sample after settling and never paints the previous position", async () => {
  const finish = pendingRequest();
  const precise = pendingRequest();
  const track = mount();
  track.move(10);
  await tick(50);
  track.move(120);
  await tick(17); // Commit the sampled pointer position before waiting for refinement.
  await tick(200);
  expect(request).toHaveBeenCalledTimes(1);
  finish();
  await tick(0);
  expect(img()?.hidden).toBe(true);
  expect(request.mock.calls[1][0]).toContain("second=12&precise=1");
  precise();
  await tick(500);
  expect(img()?.hidden).toBe(false);
  expect(request).toHaveBeenCalledTimes(2);
});

it("does not replace a cached exact frame when a previous sample resolves late", async () => {
  const track = mount();
  track.move(10);
  await tick(300);
  const finish = pendingRequest();
  track.move(100);
  await tick(30);
  track.move(10);
  await tick(30);
  const calls = revoke.mock.calls.length;
  finish();
  await tick(400);
  expect(revoke).toHaveBeenCalledTimes(calls);
  expect(request).toHaveBeenCalledTimes(3);
});

it("continues sampling after a failed request and cancels pending work on leave", async () => {
  request.mockRejectedValueOnce(new Error("unavailable"));
  const track = mount();
  track.move(10);
  await tick(50);
  track.move(50);
  await tick(80);
  expect(img()?.hidden).toBe(false);
  const finish = pendingRequest();
  await tick(200);
  expect(request.mock.calls[2][0]).toContain("second=5&precise=1");
  track.leave();
  expect(request.mock.calls[2][1]?.signal?.aborted).toBe(true);
  finish();
  await tick(300);
  expect(img()).toBeNull();
  expect(request).toHaveBeenCalledTimes(3);
});

it("recomputes time after scrolling under a stationary pointer and keeps the card in fullscreen", async () => {
  const fullscreen = document.createElement("section");
  document.body.appendChild(fullscreen);
  Object.defineProperty(document, "fullscreenElement", {
    configurable: true,
    value: fullscreen,
  });
  try {
    const finish = pendingRequest();
    const track = mount();
    track.move(10);
    expect(fullscreen.textContent).toBe("00:01");
    expect(
      fullscreen.querySelector<HTMLElement>(".lr-frame-preview")!.style
        .transform,
    ).toContain("translate3d(106px,");
    track.scroll(200);
    expect(fullscreen.textContent).toBe("00:21");
    await tick(100);
    expect(request.mock.calls[0][0]).toContain("second=21");
    track.leave();
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
    finish();
    await tick(300);
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    Reflect.deleteProperty(document, "fullscreenElement");
  }
});

it.each([
  "pointermove",
  "pointercancel",
  "fullscreenchange",
  "visibilitychange",
])("dismisses a pending hover on %s without pointerleave", async (event) => {
  const finish = pendingRequest();
  const track = mount();
  track.move(100);
  await tick(100);
  expect(img()).not.toBeNull();
  fireEvent(
    document.body,
    new MouseEvent(event, { bubbles: true, clientX: 200, clientY: 50 }),
  );
  expect(img()).toBeNull();
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  finish();
  await tick(500);
  expect(img()).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});

it("hides a drag preview when the window loses focus", async () => {
  const track = mount();
  track.drag(30);
  await tick(100);
  expect(img()?.hidden).toBe(false);
  fireEvent(window, new Event("blur"));
  expect(img()).toBeNull();
});

it("keeps the preview 8px above the rail and clears only overlapping labels", async () => {
  const track = mount();
  const gap = () => {
    const style =
      document.querySelector<HTMLElement>(".lr-frame-preview")!.style;
    return 300 - parseFloat(style.top);
  };
  track.move(300);
  expect(gap()).toBe(8);
  const label = document.createElement("span");
  label.className = "lr-track-heatmap-tip";
  label.getBoundingClientRect = () => new DOMRect(260, 273, 80, 24);
  track.bar.appendChild(label);
  track.move(301);
  await tick(17);
  expect(gap()).toBe(32);
  label.hidden = true;
  track.move(302);
  await tick(17);
  expect(gap()).toBe(8);
  label.hidden = false;
  label.className = "lr-recording-track__handle-time";
  label.getBoundingClientRect = () => new DOMRect(280, 263, 40, 12);
  track.drag(30);
  expect(gap()).toBe(42);
  track.drag(50);
  expect(gap()).toBe(8);
});

it("toggles only the preview time without reloading the same image", async () => {
  const track = mount();
  track.move(100);
  await tick(330);
  const image = img();
  expect(image?.hidden).toBe(false);
  track.heatmap(true);
  expect(document.querySelector(".lr-frame-preview span")).toBeNull();
  expect(img()).toBe(image);
  track.heatmap(false);
  expect(document.body.textContent).toContain("00:10");
  await tick(350);
  expect(request).toHaveBeenCalledTimes(2);
});

it("coalesces mouse movement and never revives a dismissed frame", async () => {
  const track = mount();
  const read = vi.spyOn(track.bar, "getBoundingClientRect");
  for (let x = 1; x <= 400; x++) track.move(x);
  await tick(17);
  expect(read).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).toContain("00:40");
  track.move(430);
  track.leave();
  await tick(500);
  expect(img()).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it("recovers the latest position if the local connection stalls", async () => {
  request.mockImplementationOnce(
    (_, options) =>
      new Promise<Response>((_, reject) => {
        options?.signal?.addEventListener("abort", () =>
          reject(new Error("aborted")),
        );
      }),
  );
  const track = mount();
  track.move(10);
  await tick(50);
  track.move(80);
  await tick(17);
  await tick(3000);
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(request.mock.calls[1][0]).toContain("second=8&precise=1");
  expect(img()?.hidden).toBe(false);
});

it("keeps displaying distinct samples through a 150ms response delay", async () => {
  let active = 0;
  let peak = 0;
  request.mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => window.setTimeout(resolve, 150));
    active--;
    return jpeg();
  });
  const track = mount();
  for (let i = 0; i < 60; i++) {
    track.move(i * 10);
    await tick(20);
  }
  expect(peak).toBe(1);
  expect(revoke.mock.calls.length).toBeGreaterThanOrEqual(6);
  expect(
    request.mock.calls.every(([, options]) => !options?.signal?.aborted),
  ).toBe(true);
  await tick(500);
  expect(request.mock.calls.at(-1)?.[0]).toContain("second=59&precise=1");
});

it("keeps the same URL for identical samples and releases only on disposal", async () => {
  request.mockImplementation(async () => {
    const response = jpeg();
    response.headers.set("ETag", '"shared"');
    response.headers.set("X-Preview-Session", "active");
    return response;
  });
  const view = mount();
  view.move(20);
  await tick(50);
  view.move(30);
  await tick(60);
  expect(request).toHaveBeenCalledTimes(2);
  expect(revoke).not.toHaveBeenCalled();
  view.leave();
  expect(revoke).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(2);
  view.unmount();
  const viewer = String(request.mock.calls[0][0]).split("&viewer=")[1];
  expect(viewer).toBeTruthy();
  expect(request.mock.calls[2][0]).toContain("/frame-release?viewer=" + viewer);
  expect(request.mock.calls[2][1]?.method).toBe("POST");
});
