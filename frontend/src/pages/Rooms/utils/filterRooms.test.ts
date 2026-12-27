import { describe, expect, it } from "vitest";
import type { Room } from "../../../types/room";
import { filterRooms } from "./filterRooms";

const defaults = {
  keyword: "",
  favOnly: false,
  autoRecordOnly: false,
  filterTagIds: [],
};

function room(id: string, overrides: Partial<Room> = {}): Room {
  return {
    id,
    displayName: "Live",
    url: `https://example.com/${id}`,
    platform: "douyin",
    monitorState: "idle",
    favorited: false,
    autoRecord: null,
    tags: [],
    ...overrides,
  } as Room;
}

function inherited(source: "tag" | "global", value: boolean) {
  return { autoRecord: { source, value } } as Room["effective"];
}

describe("room management filters", () => {
  it("separates live from idle and preserves other monitor states", () => {
    const rooms = [
      room("live", { lastLiveStatus: "live" }),
      room("offline", { lastLiveStatus: "offline" }),
      room("pending", { lastLiveStatus: null }),
      room("recording", { monitorState: "recording", lastLiveStatus: "live" }),
      room("checking", { monitorState: "checking", lastLiveStatus: "live" }),
    ];
    const ids = (state: string) => filterRooms(rooms, { ...defaults, state }).map(r => r.id);
    expect(ids("live")).toEqual(["live"]);
    expect(ids("idle")).toEqual(["offline", "pending"]);
    expect(ids("recording")).toEqual(["recording"]);
    expect(ids("checking")).toEqual(["checking"]);
  });

  it("reuses the original list when no filter is active", () => {
    const rooms = [room("first"), room("second")];
    expect(filterRooms(rooms, { ...defaults, keyword: "  " })).toBe(rooms);
  });

  it("uses the effective setting independently of recording and monitoring status", () => {
    const rooms = [
      room("manual", { autoRecord: false, monitorState: "recording" }),
      room("tag", { effective: inherited("tag", true) }),
      room("tag-off", { effective: inherited("tag", false) }),
      room("global", { effective: inherited("global", true) }),
      room("disabled", { enabled: false, monitorState: "disabled", autoRecord: true }),
      room("legacy"),
    ];
    const filters = { ...defaults, autoRecordOnly: true };
    expect(filterRooms(rooms, filters)).toEqual([rooms[1], rooms[3], rooms[4]]);
    expect(filterRooms(rooms, { ...filters, globalAutoRecord: true }))
      .toEqual([rooms[1], rooms[3], rooms[4], rooms[5]]);
  });

  it("combines both checkboxes with name or URL, platform, status and any selected tag", () => {
    const base = room("base", {
      favorited: true,
      autoRecord: true,
      tags: [{ id: "b" }] as Room["tags"],
    });
    const byUrl = { ...base, id: "url", displayName: "其他", url: "https://live.test" };
    const rooms: Room[] = [
      base, byUrl,
      { ...base, favorited: false },
      { ...base, autoRecord: false },
      { ...base, platform: "bilibili" },
      { ...base, monitorState: "recording" },
      { ...base, tags: [] },
      { ...base, displayName: "其他" },
    ];
    const filters = {
      keyword: " LIVE ", platform: "douyin", state: "idle", filterTagIds: ["a", "b"],
    };
    expect(filterRooms(rooms, { ...filters, favOnly: true, autoRecordOnly: true }))
      .toEqual([base, byUrl]);
    expect(filterRooms(rooms, { ...filters, favOnly: true, autoRecordOnly: false }))
      .toEqual([base, byUrl, rooms[3]]);
    expect(filterRooms(rooms, { ...defaults, ...filters })).toEqual(rooms.slice(0, 4));
  });
});
