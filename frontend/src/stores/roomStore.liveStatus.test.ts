import { afterEach, expect, it, vi } from "vitest";
import { checkRoomNow, fetchRooms } from "../api/rooms";
import type { Room } from "../types/room";
import { liveStatusText, roomForDisplay } from "../utils/room/liveStatus";
import { resumeRoomStatus, useRoomStore } from "./roomStore";

vi.mock("../api/rooms", () => ({ fetchRooms: vi.fn(), checkRoomNow: vi.fn() }));

function previous(id: string): Room {
  return {
    id,
    platform: "bilibili",
    url: "https://live.bilibili.com/" + id,
    displayName: id,
    lastError: null,
    favorited: false,
    autoRecord: null,
    liveNotificationEnabled: false,
    uploadEnabled: null,
    titleSource: null,
    titleUpdatedAt: null,
    titleFallbackUsed: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    enabled: true,
    monitorState: "idle",
    lastLiveStatus: "live",
    liveStatusObservedAt: null,
    lastCheckedAt: new Date().toISOString(),
    currentStreamTitle: "old",
    liveCoverUrl: "old.jpg",
    availableQualities: ["original"],
    checkIntervalSec: 60,
    activeRecording: null,
    tags: [],
    sortOrder: Number(id),
  };
}

afterEach(() => {
  vi.useRealTimers();
  useRoomStore.setState({ rooms: [] });
  resumeRoomStatus();
  vi.resetAllMocks();
});

it("does not count cached broadcasts before a real result, including checking and intermediate metadata updates", async () => {
  const rooms = Array.from({ length: 49 }, (_, i) => previous(String(i)));
  vi.mocked(fetchRooms).mockResolvedValue(rooms);
  const state = useRoomStore.getState;
  await state().fetchRooms(true);
  const live = () => state().rooms.filter((r) => r.lastLiveStatus === "live");
  expect(live()).toHaveLength(0);
  expect(liveStatusText(state().rooms[0].lastLiveStatus)).toBe("待检测");
  const checking: Room = {
    ...rooms[1],
    monitorState: "checking",
    displayName: "updated",
  };
  state().upsertRoom(checking);
  expect(state().rooms[1]).toMatchObject({
    lastLiveStatus: null,
    currentStreamTitle: null,
    liveCoverUrl: null,
    availableQualities: [],
  });
  state().upsertRoom({ ...checking, monitorState: "failed" });
  expect(state().rooms[1].lastLiveStatus).toBe("unknown");
  const fresh = { ...rooms[1], liveStatusObservedAt: Date.now() };
  state().upsertRoom(fresh);
  expect(live().map((r) => r.id)).toEqual(["1"]);
  state().upsertRoom({ ...fresh, monitorState: "checking" });
  expect(live()).toHaveLength(1);
  state().upsertRoom({ ...fresh, lastLiveStatus: "offline" });
  expect(live()).toHaveLength(0);
  expect(rooms[1].lastLiveStatus).toBe("live");
  expect(fetchRooms).toHaveBeenCalledTimes(1);
});

it("keeps recent background results and recording sessions, discarding missed cycles on resume without network requests", () => {
  vi.useFakeTimers();
  const now = Date.now();
  const old = { ...previous("1"), liveStatusObservedAt: now };
  const active = {
    ...old,
    id: "2",
    monitorState: "reconnecting" as const,
    activeRecording: {
      recordingId: "rec",
      startedAt: new Date().toISOString(),
    },
  };
  const fresh = { ...old, id: "3", liveStatusObservedAt: now + 120000 };
  const slow = {
    ...old,
    id: "4",
    effective: {
      checkIntervalSec: { value: 180, source: "tag" },
    } as Room["effective"],
  };
  useRoomStore.setState({ rooms: [old, active, fresh, slow] });
  vi.setSystemTime(now + 120000);
  const before = useRoomStore.getState().rooms;
  resumeRoomStatus();
  expect(useRoomStore.getState().rooms).toBe(before);
  vi.setSystemTime(now + 121000);
  resumeRoomStatus();
  const rooms = useRoomStore.getState().rooms;
  expect(rooms[0].lastLiveStatus).toBeNull();
  expect(rooms[1]).toBe(active);
  expect(rooms[2]).toBe(fresh);
  expect(rooms[3]).toBe(slow);
  useRoomStore.getState().upsertRoom({ ...old, monitorState: "checking" });
  expect(useRoomStore.getState().rooms[0].lastLiveStatus).toBeNull();
  expect(fetchRooms).not.toHaveBeenCalled();
});

it("preserves active sessions and compatibility with services without observation metadata", () => {
  const room = previous("1");
  const legacy = { ...room };
  delete legacy.liveStatusObservedAt;
  expect(roomForDisplay(legacy, Date.now())).toBe(legacy);
  const recording: Room = {
    ...room,
    monitorState: "recording",
    activeRecording: { recordingId: "r", startedAt: "start" },
  };
  expect(roomForDisplay(recording, Date.now())).toBe(recording);
  expect(
    roomForDisplay({ ...room, lastLiveStatus: "offline" }, Date.now())
      .lastLiveStatus,
  ).toBeNull();
  expect(
    roomForDisplay({ ...room, monitorState: "recording" }, Date.now())
      .lastLiveStatus,
  ).toBeNull();
});

it("clears the manual check indicator after a rejected request without changing the last observation", async () => {
  const room = { ...previous("1"), liveStatusObservedAt: Date.now() };
  useRoomStore.setState({ rooms: [room] });
  vi.mocked(checkRoomNow).mockRejectedValueOnce(new Error("offline"));
  const pending = useRoomStore.getState().checkRoomNow(room.id);
  expect(useRoomStore.getState().actingAction).toBe("check");
  await expect(pending).rejects.toThrow("offline");
  expect(useRoomStore.getState().actingAction).toBeNull();
  expect(useRoomStore.getState().rooms[0]).toBe(room);
});
