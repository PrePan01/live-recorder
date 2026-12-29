import { describe, expect, it } from "vitest";
import type { Room } from "../../types/room";
import type { RoomInsight } from "../../api/rooms";
import {
  isMonitorSort,
  sortMonitorRooms,
  type MonitorSort,
} from "./monitorSort";

const rooms = ["a", "b", "c", "missing"].map((id) => ({ id }) as Room);
const insights = {
  a: {
    sorting: {
      lastRecordedAt: "2026-10-01T12:00:00Z",
      lastLiveAt: null,
      totalDurationMs: 100,
      totalRecordings: 2,
    },
  },
  b: {
    sorting: {
      lastRecordedAt: "2026-10-02T12:00:00Z",
      lastLiveAt: "2026-10-01T12:00:00Z",
      totalDurationMs: 500,
      totalRecordings: 1,
    },
  },
  c: {
    sorting: {
      lastRecordedAt: "2026-10-01T12:00:00Z",
      lastLiveAt: "2026-10-02T12:00:00Z",
      totalDurationMs: 100,
      totalRecordings: 3,
    },
  },
} as unknown as Record<string, RoomInsight>;

describe("monitor sort", () => {
  it.each<[MonitorSort, string[]]>([
    ["lastRecordedAt", ["b", "a", "c", "missing"]],
    ["lastLiveAt", ["c", "b", "a", "missing"]],
    ["totalDurationMs", ["b", "a", "c", "missing"]],
    ["totalRecordings", ["c", "a", "b", "missing"]],
  ])(
    "sorts %s descending, retaining manual order for ties and missing history",
    (mode, ids) => {
      expect(
        sortMonitorRooms(rooms, insights, mode).map((room) => room.id),
      ).toEqual(ids);
      expect(rooms.map((room) => room.id)).toEqual(["a", "b", "c", "missing"]);
    },
  );
  it("preserves manual order and falls back while metrics are unavailable", () => {
    expect(sortMonitorRooms(rooms, insights, "manual")).toBe(rooms);
    expect(sortMonitorRooms(rooms, {}, "lastRecordedAt")).toEqual(rooms);
    expect(isMonitorSort("lastLiveAt")).toBe(true);
    expect(isMonitorSort("invalid")).toBe(false);
  });
});

it("keeps ties and non-finite or missing values stable without mutating the input", () => {
  const sample = [
    null,
    "invalid",
    "2025-01-01T00:00:00Z",
    "2025-01-01T01:00:00+01:00",
    Infinity,
    NaN,
    undefined,
    0,
  ];
  const input = sample.map((_, i) => ({ id: String(i) }) as Room);
  const data = Object.fromEntries(
    sample.map((lastLiveAt, i) => [i, { sorting: { lastLiveAt } }]),
  ) as unknown as Record<string, RoomInsight>;
  expect(sortMonitorRooms(input, data, "lastLiveAt").map((r) => r.id)).toEqual([
    "2",
    "3",
    "7",
    "0",
    "1",
    "4",
    "5",
    "6",
  ]);
  expect(input.map((r) => r.id)).toEqual(sample.map((_, i) => String(i)));
});
