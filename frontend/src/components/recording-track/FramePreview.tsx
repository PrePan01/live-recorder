import { memo, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useFramePreview } from "./useFramePreview";
import { playbackClock } from "../../utils/player/playbackClock";
import { timelineSecondAt } from "../../utils/timeline/recordingTimeline";

type Props = {
  id: string;
  heatmapVisible: boolean;
  rail: RefObject<HTMLDivElement | null>;
  end: number;
  duration: number;
  zoom: number;
  scrollLeft: number;
  dragSecond: number | null;
};

type Point = { left: number; top: number; second: number };

const previewWidth = 192;

function previewPosition(bar: HTMLElement, x: number, railTop: number) {
  const half = Math.min(previewWidth / 2, window.innerWidth * 0.45);
  const left = Math.max(half + 10, Math.min(window.innerWidth - half - 10, x));
  // Only leave additional space where a time label would be covered.
  let bottom = railTop - 8;
  for (const label of bar.querySelectorAll(
    ".lr-track-heatmap-tip:not([hidden]), .lr-recording-track__handle-time",
  )) {
    const bounds = label.getBoundingClientRect();
    if (bounds.width && bounds.right > left - half && bounds.left < left + half)
      bottom = Math.min(bottom, bounds.top - 5);
  }
  return { left, top: bottom };
}

export const FramePreview = memo(function FramePreview({
  id,
  heatmapVisible,
  rail,
  end,
  duration,
  zoom,
  scrollLeft,
  dragSecond,
}: Props) {
  const [point, setPoint] = useState<Point | null>(null);
  const cursor = useRef<number | null>(null);
  useLayoutEffect(() => {
    const bar = rail.current;
    if (!bar) return;
    let pending: number | null = null;
    const cancelPending = () => {
      if (pending !== null) cancelAnimationFrame(pending);
      pending = null;
    };
    const hide = () => {
      cancelPending();
      cursor.current = null;
      setPoint(null);
    };
    function show() {
      pending = null;
      if (!bar || (cursor.current == null && dragSecond == null)) return hide();
      const rect = bar.getBoundingClientRect();
      const scale = rect.width / (bar.offsetWidth || 1);
      const left = rect.left + bar.clientLeft * scale;
      const width = bar.clientWidth * scale;
      const x =
        dragSecond == null
          ? cursor.current!
          : left + (width * dragSecond) / duration;
      if (!width || x < left || x > left + (width * end) / duration)
        return hide();
      const second =
        dragSecond ?? timelineSecondAt(x, left, width, duration, end);
      setPoint({ second, ...previewPosition(bar, x, rect.top) });
    }
    const move = (event: PointerEvent) => {
      if (
        event.buttons ||
        event.pointerType === "touch" ||
        (event.target instanceof Element &&
          event.target.closest(
            ".lr-recording-track__marker,.lr-recording-track__gap",
          ))
      )
        return hide();
      const entering = cursor.current == null;
      cursor.current = event.clientX;
      // Show the first timestamp immediately, then sample only the last pointer
      // position per paint. Dragging is already sampled by useRecordingTrack.
      if (entering) show();
      else if (pending === null) pending = requestAnimationFrame(show);
    };
    if (dragSecond != null) cursor.current = null;
    show();
    if (dragSecond != null) return;
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerleave", hide);
    bar.addEventListener("pointerdown", hide);
    window.addEventListener("resize", hide);
    return () => {
      cancelPending();
      bar.removeEventListener("pointermove", move);
      bar.removeEventListener("pointerleave", hide);
      bar.removeEventListener("pointerdown", hide);
      window.removeEventListener("resize", hide);
    };
  }, [rail, end, duration, zoom, scrollLeft, dragSecond, heatmapVisible]);

  // The portal lives outside the player. A hidden rail or an interrupted
  // pointer sequence need not deliver pointerleave to the original element.
  const visible = point !== null;
  const dragging = dragSecond !== null;
  useLayoutEffect(() => {
    const bar = rail.current;
    if (!visible || !bar) return;
    const dismiss = () => {
      cursor.current = null;
      setPoint(null);
    };
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !bar.contains(event.target))
        dismiss();
    };
    const exitWindow = (event: PointerEvent) => {
      if (event.relatedTarget == null) dismiss();
    };
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    if (!dragging) {
      window.addEventListener("pointermove", outside, options);
      window.addEventListener("pointerdown", outside, options);
      window.addEventListener("pointerout", exitWindow, options);
    }
    window.addEventListener("pointercancel", dismiss, options);
    window.addEventListener("blur", dismiss, { signal: controller.signal });
    window.addEventListener("pagehide", dismiss, options);
    document.addEventListener("visibilitychange", dismiss, options);
    document.addEventListener("fullscreenchange", dismiss, options);
    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(([entry]) => {
            if (!entry?.isIntersecting && !controller.signal.aborted) dismiss();
          });
    observer?.observe(bar);
    return () => {
      controller.abort();
      observer?.disconnect();
    };
  }, [visible, dragging, rail]);

  const target = point
    ? Math.min(point.second, Math.max(0, end - 0.1))
    : undefined;
  const frame = useFramePreview(id, target);
  if (!point) return null;
  return createPortal(
    <div
      className="lr-frame-preview"
      aria-hidden="true"
      style={{
        transform: `translate3d(${point.left}px, 0, 0) translate(-50%, -100%)`,
        top: point.top,
        maxWidth: Math.min(previewWidth, window.innerWidth * 0.9),
        maxHeight: Math.max(0, point.top - 6),
      }}
    >
      <img ref={frame} alt="" hidden />
      {!heatmapVisible && <span>{playbackClock(point.second)}</span>}
    </div>,
    document.fullscreenElement ?? document.body,
  );
});
