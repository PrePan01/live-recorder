import { expect, it } from "vitest";
import { HeatmapCounts, heatHeight, pixelEnvelope, trendWindow } from "./danmakuHeatmap";

function series(values: number[]) {
  const data = new HeatmapCounts();
  data.apply({ reset: true, version: "a", counts: values.map((value, i) => [i, value]) });
  return data;
}

it("distinguishes an isolated burst from five steady seconds with the same total", () => {
  const data = series([0, 0, 50, 0, 0, 10, 10, 10, 10, 10]);
  expect(pixelEnvelope(data, 0.2, 0, 2, 10)).toEqual([
    { min: 0, max: 50, second: 2 },
    { min: 10, max: 10, second: 5 },
  ]);
  expect(data.at(2)).toBe(50);
  expect(data.at(3)).toBe(0);
  expect(data.at(9) / data.maximum).toBe(0.2);
});

it("maps every second once at fractional scales, independent of scrolling", () => {
  const values = Array.from({ length: 1200 }, (_, i) => (i * 71) % 97);
  const data = series(values);
  for (const scale of [0.01, 0.07, 0.125, 0.35, 0.94]) {
    const columns = pixelEnvelope(data, scale, 0, 1200, 1199.1);
    expect(pixelEnvelope(data, scale, 2, 10, 1199.1)).toEqual(columns.slice(2, 12));
    for (const [i, col] of columns.entries()) {
      const start = Math.ceil(i / scale);
      const slice = values.slice(start, Math.ceil((i + 1) / scale));
      const max = Math.max(...slice);
      expect(col).toEqual({ min: Math.min(...slice), max, second: start + slice.indexOf(max) });
    }
  }
});

it("invalidates cached blocks on late arrivals, peak correction and reset", () => {
  const data = series(Array(64).fill(3));
  expect(data.range(0, 64)).toEqual({ min: 3, max: 3, second: 0 });
  data.apply({ reset: false, version: "b", counts: [[45, 100], [10, 100]] });
  expect(data.range(0, 64)).toEqual({ min: 3, max: 100, second: 10 });
  data.apply({ reset: false, version: "c", counts: [[10, 0], [45, 9]] });
  expect(data.maximum).toBe(9);
  expect(data.range(0, 64)).toEqual({ min: 0, max: 9, second: 45 });
  data.apply({ reset: true, version: "d", counts: [[10000, 7]] });
  expect(data.at(45)).toBe(0);
  expect(data.maximum).toBe(7);
  expect(data.range(0, 10001)).toEqual({ min: 0, max: 7, second: 10000 });
});

it("clips future space and includes the current partial second without extrapolation", () => {
  const data = series([0, 0, 0, 0, 1, 2, 90]);
  expect(pixelEnvelope(data, 0.25, 0, 100, 5.2)).toEqual([
    { min: 0, max: 0, second: 0 },
    { min: 1, max: 2, second: 5 },
  ]);
});

it("clips the moving average at both ends and keeps hover data independent", () => {
  const data = series([0, 0, 50, 0, 0, 10, 10, 10, 10, 10]);
  const trend = data.trend(5, 10);
  expect(trend.at(0)).toBeCloseTo(50 / 3);
  expect(trend.at(2)).toBe(10);
  expect(trend.at(9)).toBe(10);
  expect(data.trend(1, 10).at(2)).toBe(50);
  expect(pixelEnvelope(data, 0.2, 0, 2, 10)[0]).toMatchObject({ max: 50, second: 2 });
});

it("recalculates cached trends for growing live tails, corrections and resets", () => {
  const values = Array.from({length: 100}, (_, i) => i % 11);
  const data = series(values);
  for (const end of [1, 21, 22, 22, 80, 32, 100]) {
    const t = Math.floor(end / 3);
    values[t] += 1;
    data.apply({reset:false, version:"b", counts:[[t, values[t]]]});
    for (const window of [3, 5, 15]) {
      const trend = data.trend(window, end);
      const r = Math.floor(window / 2);
      for (let i = 0; i < end; i++) {
        const slice = values.slice(Math.max(i-r, 0), Math.min(i+r+1, end));
        expect(trend.at(i)).toBeCloseTo(slice.reduce((a,b) => a+b, 0)/slice.length);
      }
    }
  }
  data.apply({reset:true, version:"c", counts:[[0,3]]});
  expect(data.trend(5, 1).at(0)).toBe(3);
});

it("reserves headroom for rare spikes and switches to raw seconds at detailed zoom", () => {
  const data = series([...Array(98).fill(2), 13, 54]);
  expect(data.reference(100)).toBe(13);
  expect(heatHeight(13, 13, 54)).toBeCloseTo(0.85);
  expect(heatHeight(54, 13, 54)).toBe(1);
  expect(heatHeight(4, 13, 54)).toBeCloseTo(2 * heatHeight(2, 13, 54));
  expect([0.1, 0.6, 2, 5].map(trendWindow)).toEqual([15, 5, 3, 1]);
});

it("handles sparse peaks on either side of block boundaries without scanning silent hours", () => {
  const data = series([]);
  data.apply({ reset: true, version: "sparse", counts: [[259199, 30], [32, 15], [31, 15]] });
  const trend = data.trend(15, 259200);
  expect(trend.at(24)).toBe(1);
  expect(trend.at(31)).toBe(2);
  expect(trend.at(39)).toBe(1);
  expect(trend.at(40)).toBe(0);
  expect(trend.at(259199)).toBe(30 / 8);
  expect(trend.at(259192)).toBe(2);
  data.apply({ reset: false, version: "late", counts: [[1000, 60]] });
  expect(data.trend(15, 259200).at(1000)).toBe(4);
});
