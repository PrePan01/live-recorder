import { heatHeight, pixelEnvelope, trendWindow, type HeatmapCounts } from "../../utils/timeline/danmakuHeatmap";

export function drawHeatmap(
  node: HTMLCanvasElement, counts: HeatmapCounts, pixelsPerSecond: number,
  left: number, right: number, end: number, ratio: number,
) {
  const first = Math.floor(left * ratio);
  const width = Math.ceil(right * ratio) - first;
  const height = Math.round(node.clientHeight * ratio);
  if (!height || !counts.maximum || width <= 0) return;
  node.style.left = first / ratio + "px";
  node.style.width = width / ratio + "px";
  if (node.width !== width) node.width = width;
  if (node.height !== height) node.height = height;
  const ctx = node.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, width, height);

  // CSS pixels determine the trend. Physical pixels determine peak resolution.
  const scale = pixelsPerSecond * ratio;
  const window = trendWindow(pixelsPerSecond);
  const trend = counts.trend(window, end);
  const duration = Math.ceil(end);
  const reference = trend.reference(duration);
  const maximum = trend.maximum;
  const wave = new Path2D();
  const start = Math.max(0, Math.floor(first / scale) - 1);
  const stop = Math.min(end, Math.ceil((first + width) / scale) + 1);
  if (start >= stop) return;
  const startX = start * scale - first;
  const endX = stop * scale - first;
  let level = height;
  let started = false;

  function sample(x: number, value: number) {
    level = value ? height - heatHeight(value, reference, maximum) * (height - ratio) : height + ratio;
    if (!started) wave.moveTo(startX, level);
    started = true;
    wave.lineTo(x, level);
  }

  // Keep the raw peak for hover even when the displayed curve is smoothed.
  const columns = scale < 1 ? pixelEnvelope(counts, scale, first, width, end) : undefined;
  if (columns) {
    const smoothed = pixelEnvelope(trend, scale, first, width, end);
    for (let x = 0; x < columns.length; x++) {
      sample(x + 0.5, smoothed[x].max);
    }
  } else {
    for (let t = start; t < stop; t++) {
      sample((t + Math.min(1, stop - t) / 2) * scale - first, trend.at(t));
    }
  }
  wave.lineTo(endX, level);
  const area = new Path2D(wave);
  area.lineTo(endX, height);
  area.lineTo(startX, height);
  area.closePath();
  const gold = ctx.createLinearGradient(0, 0, 0, height);
  gold.addColorStop(0, "#fff3a6");
  gold.addColorStop(0.7, "rgb(251, 209, 0)");
  ctx.fillStyle = gold;
  ctx.fill(area);
  ctx.strokeStyle = "#785000";
  ctx.lineWidth = 0.8 * ratio;
  ctx.lineJoin = "round";
  ctx.stroke(wave);
  return columns ? { columns, first, ratio } : undefined;
}
