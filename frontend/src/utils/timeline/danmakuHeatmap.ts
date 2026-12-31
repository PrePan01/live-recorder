import type { HeatmapPage } from "../../api/danmaku";

// Sparse storage keeps long gaps cheap. Reuse extrema for complete blocks
// instead of rebuilding all recording-wide buckets on every zoom change.
const BLOCK = 32;

export interface Extremes {
  min: number;
  max: number;
  second: number;
}

interface Block {
  values: Float64Array;
  summary?: Extremes;
}

function scan(values: Float64Array, start: number, end: number, base: number): Extremes {
  let min = Infinity, max = -1, second = start;
  for (let i = start; i < end; i++) {
    const count = values[i - base];
    if (count < min) min = count;
    if (count > max) {
      max = count;
      second = i;
    }
  }
  return { min, max, second };
}

class HeatmapSeries {
  private blocks = new Map<number, Block>();
  private frequencies = new Map<number, number>();
  private sorted?: number[];
  private length = 0;

  private levels() {
    return this.sorted ??= [...this.frequencies.keys()].sort((a, b) => a - b);
  }

  get maximum() { return this.levels().at(-1) ?? 0; }

  // Include silent seconds in P99. For very sparse recordings use nonzero
  // samples as the fallback rather than dividing by a zero reference.
  reference(duration: number) {
    let rank = Math.floor((duration - 1) * 0.99) - (duration - this.length);
    if (rank < 0) rank = Math.floor((this.length - 1) * 0.99);
    for (const value of this.levels()) {
      rank -= this.frequencies.get(value)!;
      if (rank < 0) return value;
    }
    return this.maximum;
  }

  protected clear() {
    this.blocks.clear();
    this.frequencies.clear();
    this.sorted = undefined;
    this.length = 0;
  }

  protected set(second: number, count: number) {
    const base = second - second % BLOCK;
    let block = this.blocks.get(base);
    if (!block) {
      if (!count) return;
      block = { values: new Float64Array(BLOCK) };
      this.blocks.set(base, block);
    }
    const old = block.values[second - base];
    if (count === old) return;
    block.values[second - base] = count;
    block.summary = undefined;
    this.sorted = undefined;
    if (old) {
      const remaining = this.frequencies.get(old)! - 1;
      if (remaining) this.frequencies.set(old, remaining);
      else this.frequencies.delete(old);
      this.length--;
    }
    if (count) {
      this.frequencies.set(count, (this.frequencies.get(count) ?? 0) + 1);
      this.length++;
    }
  }

  // During a cold build skip long silent stretches. Include the window
  // margin on both sides of each populated block so peaks cross block edges.
  visitActiveRanges(end: number, radius: number, visit: (from: number, to: number) => void) {
    let start = 0, stop = 0;
    for (const base of [...this.blocks.keys()].sort((a, b) => a - b)) {
      if (base >= end) break;
      if (base - radius > stop) {
        if (stop > start) visit(start, stop);
        start = base - radius;
      }
      stop = Math.min(end, base + BLOCK + radius);
    }
    if (stop > start) visit(start, stop);
  }

  at(second: number) {
    const offset = second % BLOCK;
    return this.blocks.get(second - offset)?.values[offset] ?? 0;
  }

  // Half-open interval. On ties the earliest peak wins.
  range(start: number, end: number): Extremes {
    let min = Infinity, max = 0, second = start;
    for (let base = start - start % BLOCK; base < end; base += BLOCK) {
      const block = this.blocks.get(base);
      if (!block) {
        min = 0;
        continue;
      }
      const lo = Math.max(start, base);
      const hi = Math.min(end, base + BLOCK);
      const part = hi - lo === BLOCK
        ? (block.summary ??= scan(block.values, lo, hi, base))
        : scan(block.values, lo, hi, base);
      min = Math.min(min, part.min);
      if (part.max > max) {
        max = part.max;
        second = part.second;
      }
    }
    return { min: Math.min(min, max), max, second };
  }
}

export function trendWindow(pixelsPerSecond: number) {
  if (pixelsPerSecond >= 4) return 1;
  if (pixelsPerSecond >= 1) return 3;
  return pixelsPerSecond >= 0.25 ? 5 : 15;
}

// Linear up to P99, then reserve the top 15% for outliers.
export function heatHeight(value: number, reference: number, maximum: number) {
  if (!value || !maximum) return 0;
  if (!reference || maximum <= reference) return value / maximum;
  if (value <= reference) return 0.85 * value / reference;
  return 0.85 + 0.15 * Math.log(value / reference) / Math.log(maximum / reference);
}

class RollingTrend extends HeatmapSeries {
  private lengthSeconds = 0;
  private changed = new Set<number>();

  invalidate(second: number) {
    this.changed.add(second);
  }

  update(source: HeatmapCounts, radius: number, end: number) {
    const previous = this.lengthSeconds;
    if (end === previous && !this.changed.size) return;
    const rebuild = !previous || end < previous || this.changed.size * (2 * radius + 1) > end;
    // Only the moving tail and neighbours of late messages can change.
    const start = Math.max(0, previous - radius);
    const refresh = (from: number, until: number) => {
      let sum = 0;
      for (let i = Math.max(0, from - radius); i < Math.min(end, from + radius); i++) sum += source.at(i);
      for (let i = from; i < until; i++) {
        if (i + radius < end) sum += source.at(i + radius);
        const span = Math.min(end, i + radius + 1) - Math.max(0, i - radius);
        this.set(i, sum / span);
        if (i >= radius) sum -= source.at(i - radius);
      }
    };
    if (rebuild) {
      this.clear();
      source.visitActiveRanges(end, radius, refresh);
    } else {
      if (end !== previous) refresh(start, end);
      const cutoff = end === previous ? end : start;
      for (const second of this.changed) {
        const from = Math.max(0, second - radius);
        if (second < end && from < cutoff) refresh(from, Math.min(cutoff, second + radius + 1));
      }
    }
    this.changed.clear();
    this.lengthSeconds = end;
  }
}

export class HeatmapCounts extends HeatmapSeries {
  private trends = new Map<number, RollingTrend>();

  apply(page: HeatmapPage) {
    if (page.reset) {
      this.clear();
      this.trends.clear();
    }
    for (const [second, count] of page.counts) {
      this.set(second, count);
      for (const trend of this.trends.values()) trend.invalidate(second);
    }
  }

  trend(window: number, duration: number): HeatmapSeries {
    if (window === 1) return this;
    let trend = this.trends.get(window);
    if (!trend) {
      trend = new RollingTrend();
      this.trends.set(window, trend);
    }
    trend.update(this, (window - 1) / 2, Math.ceil(duration));
    return trend;
  }
}

// Coordinates are in backing-store pixels, anchored at the start of the rail.
// Each second belongs to exactly one column, even after fractional scrolling.
export function pixelEnvelope(
  counts: HeatmapSeries, scale: number, firstPixel: number, width: number, end: number,
) {
  const columns: Extremes[] = [];
  const limit = Math.ceil(end);
  const boundary = (pixel: number) => Math.min(limit, Math.ceil(pixel / scale));
  let start = boundary(firstPixel);
  for (let i = 0; i < width && start < limit; i++) {
    const next = boundary(firstPixel + i + 1);
    columns.push(counts.range(start, next));
    start = next;
  }
  return columns;
}
