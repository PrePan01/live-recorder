import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createHeatmapSession } from "../../api/danmakuHeatmapSession";
import { useServiceStore } from "../../stores/serviceStore";
import { useDanmakuStore } from "../../stores/danmakuStore";
import type { HeatmapCounts } from "../../utils/timeline/danmakuHeatmap";
import { TIMELINE_VISUAL_OVERFLOW } from "../../utils/timeline/timelineZoom";
import { playbackClock } from "../../utils/player/playbackClock";
import { drawHeatmap } from "./drawHeatmap";

const pixelRatio = () => window.devicePixelRatio || 1;
function observePixelRatio(update: () => void) {
  const match = () => window.matchMedia(`(resolution: ${pixelRatio()}dppx)`);
  let query = match();
  function change() {
    query.removeEventListener("change", change);
    query = match();
    query.addEventListener("change", change);
    update();
  }
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
}

interface Props {
  id: string;
  previewToken?: string;
  live: boolean;
  end: number;
  duration: number;
  width: number;
  zoom: number;
  scrollLeft: number;
  dragging: boolean;
}

export const DanmakuHeatmap = memo(function DanmakuHeatmap({
  id,
  previewToken,
  live,
  end,
  duration,
  width,
  zoom,
  scrollLeft,
  dragging,
}: Props) {
  const [data, setData] = useState<{ counts: HeatmapCounts }>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const hover = useRef<{ x: number; y: number } | null>(null);
  const tip = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const session = createHeatmapSession(id, live, (counts) => setData({ counts }), undefined, previewToken);
    const connection =
      live &&
      useServiceStore.subscribe((state, previous) => {
        if (state.sseConnected && !previous.sseConnected) session.refresh();
      });
    const status =
      live &&
      useDanmakuStore.subscribe((state, previous) => {
        if (
          state.statusByRecording[id]?.state !==
          previous.statusByRecording[id]?.state
        )
          session.refresh();
      });
    return () => {
      if (connection) connection();
      if (status) status();
      session.close();
    };
  }, [id, live, previewToken]);

  // The rail has a 2px border. Only allocate pixels for the visible slice.
  const pixels = Math.max(1, width * zoom - 4);
  const left = Math.max(0, scrollLeft - TIMELINE_VISUAL_OVERFLOW - 2);
  const right = Math.min(pixels, scrollLeft + width + TIMELINE_VISUAL_OVERFLOW);
  const ratio = useSyncExternalStore(observePixelRatio, pixelRatio, () => 1);
  const envelope = useRef<ReturnType<typeof drawHeatmap>>(undefined);
  const visible = !!data?.counts.maximum && end > 0 && duration > 0;

  useLayoutEffect(() => {
    const node = canvas.current;
    if (!node || !data || !visible || right <= left) return;
    envelope.current = drawHeatmap(
      node,
      data.counts,
      pixels / duration,
      left,
      right,
      end,
      ratio,
    );
  }, [data, duration, end, left, pixels, right, ratio, visible]);

  useLayoutEffect(() => {
    const rail = canvas.current?.parentElement;
    const label = tip.current;
    if (!rail || !label || !data || !visible || dragging) {
      hover.current = null;
      return;
    }
    function hide() {
      hover.current = null;
      if (label) label.hidden = true;
    }
    function move(event: PointerEvent) {
      if (
        !rail ||
        !label ||
        !data ||
        event.buttons ||
        event.pointerType === "touch"
      )
        return hide();
      hover.current = { x: event.clientX, y: event.clientY };
      show(event.clientX, event.target);
    }
    function show(clientX: number, target: EventTarget | null) {
      if (
        !rail ||
        !label ||
        !data ||
        !(target instanceof Element) ||
        !rail.contains(target)
      )
        return hide();
      if (
        target.closest(
          ".lr-recording-track__marker,.lr-recording-track__gap,.lr-recording-track__handle,.lr-recording-track__playhead",
        )
      )
        return hide();
      const rect = rail.getBoundingClientRect();
      // offsetWidth rounds fractional zoom widths, which can select the adjacent pixel.
      const x =
        ((clientX - rect.left) * (pixels + 4)) / rect.width - rail.clientLeft;
      const second = (x / pixels) * duration;
      if (second < 0 || second >= end) return hide();
      const frame = envelope.current;
      const peak = frame?.columns[Math.floor(x * frame.ratio) - frame.first];
      const time = peak?.second ?? Math.floor(second);
      const count = peak?.max ?? data.counts.at(time);
      const text = `${playbackClock(time)}(${count}条弹幕)`;
      if (label.textContent !== text) label.textContent = text;
      label.hidden = false;
      const half = label.offsetWidth / 2;
      label.style.left =
        Math.max(left + half, Math.min(right - half, x)) + "px";
    }
    const point = hover.current;
    if (point) show(point.x, document.elementFromPoint(point.x, point.y));
    rail.addEventListener("pointermove", move);
    rail.addEventListener("pointerleave", hide);
    rail.addEventListener("pointerdown", hide);
    return () => {
      label.hidden = true;
      rail.removeEventListener("pointermove", move);
      rail.removeEventListener("pointerleave", hide);
      rail.removeEventListener("pointerdown", hide);
    };
  }, [data, dragging, duration, end, left, pixels, right, ratio, visible]);

  if (!visible) return null;
  return (
    <>
      <canvas ref={canvas} className="lr-track-heatmap" aria-hidden="true" />
      <span ref={tip} className="lr-track-heatmap-tip" role="tooltip" hidden />
    </>
  );
});
