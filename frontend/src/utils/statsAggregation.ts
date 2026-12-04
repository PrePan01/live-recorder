import type { Dayjs } from "dayjs";
import { OTHER_NAME, type StatMetric } from "../constant/statsDashboardConstants";
import { formatBytes } from "./format";

export interface MetricRow {
  recordings: number;
  bytes: number;
  durationMs: number;
}

export function metricValue(row: MetricRow, metric: StatMetric): number {
  return row[metric];
}

export function formatMetric(value: number, metric: StatMetric): string {
  if (metric === "bytes") return value > 0 ? formatBytes(value) : "0 B";
  if (metric === "durationMs") {
    if (value >= 3_600_000) return `${(value / 3_600_000).toFixed(1)} 小时`;
    if (value >= 60_000) return `${Math.round(value / 60_000)} 分钟`;
    return value > 0 ? `${Math.round(value / 1000)} 秒` : "0 分钟";
  }
  return `${value} 场`;
}

export function formatAxisLabel(value: number, metric: StatMetric): string {
  if (metric === "bytes") return value > 0 ? formatBytes(value) : "0 B";
  if (metric === "durationMs") {
    if (value >= 3_600_000) return `${+(value / 3_600_000).toFixed(1)} 时`;
    if (value >= 60_000) return `${Math.round(value / 60_000)} 分`;
    return `${Math.round(value / 1000)} 秒`;
  }
  return `${value}`;
}

export function unmeasuredBytesNote(row: MetricRow): boolean {
  return row.bytes === 0 && row.recordings > 0;
}

export function unmeasuredDurationNote(row: MetricRow): boolean {
  return row.durationMs === 0 && row.recordings > 0;
}

export function resolveRoomName(
  roomId: string,
  snapshot: string,
  rooms: ReadonlyArray<{ id: string; displayName: string }>,
): string {
  const current = rooms.find((r) => r.id === roomId)?.displayName;
  if (current && current.trim()) return current.trim();
  if (snapshot && snapshot.trim()) return snapshot.trim();
  return "未知房间";
}

export interface NamedMetricRow extends MetricRow {
  name: string;
}

export interface PieDatum extends MetricRow {
  name: string;
  value: number;
}

export function toPieData(
  rows: readonly NamedMetricRow[],
  metric: StatMetric,
): PieDatum[] {
  return rows
    .map((r) => ({
      name: r.name,
      recordings: r.recordings,
      bytes: r.bytes,
      durationMs: r.durationMs,
      value: metricValue(r, metric),
    }))
    .sort(
      (a, b) =>
        b.value - a.value || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
}

export function rollupTop(data: readonly PieDatum[], topN: number): PieDatum[] {
  if (data.length <= topN) return [...data];
  const top = data.slice(0, topN);
  const totals = data.reduce(
    (acc, d) => ({
      recordings: acc.recordings + d.recordings,
      bytes: acc.bytes + d.bytes,
      durationMs: acc.durationMs + d.durationMs,
      value: acc.value + d.value,
    }),
    { recordings: 0, bytes: 0, durationMs: 0, value: 0 },
  );
  const topSum = top.reduce(
    (acc, d) => ({
      recordings: acc.recordings + d.recordings,
      bytes: acc.bytes + d.bytes,
      durationMs: acc.durationMs + d.durationMs,
      value: acc.value + d.value,
    }),
    { recordings: 0, bytes: 0, durationMs: 0, value: 0 },
  );
  return [
    ...top,
    {
      name: OTHER_NAME,
      recordings: totals.recordings - topSum.recordings,
      bytes: totals.bytes - topSum.bytes,
      durationMs: totals.durationMs - topSum.durationMs,
      value: totals.value - topSum.value,
    },
  ];
}

export function cssVar(name: string, fallback: string): string {
  if (typeof window === "undefined" || typeof getComputedStyle !== "function")
    return fallback;
  const v = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
  return v || fallback;
}

export interface MonthCell {
  day: number;
  weekday: number;
  week: number;
  date: string;
}

export function buildMonthGrid(month: Dayjs): {
  cells: MonthCell[];
  weekCount: number;
} {
  const first = month.startOf("month");
  const firstWeekday = (first.day() + 6) % 7; // day(): 0=周日 → 0=周一 制
  const total = first.add(1, "month").diff(first, "day");
  const cells: MonthCell[] = [];
  for (let i = 0; i < total; i++) {
    const d = first.add(i, "day");
    cells.push({
      day: d.date(),
      weekday: (d.day() + 6) % 7,
      week: Math.floor((firstWeekday + i) / 7),
      date: d.format("YYYY-MM-DD"),
    });
  }
  const weekCount = Math.floor((firstWeekday + total - 1) / 7) + 1;
  return { cells, weekCount };
}
