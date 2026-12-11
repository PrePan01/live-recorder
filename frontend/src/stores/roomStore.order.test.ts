import { afterEach, describe, expect, it, vi } from "vitest";
import type { Room } from "../types/room";

vi.mock("../api/rooms", () => ({
  reorderRooms: vi.fn(),
  fetchRooms: vi.fn(),
}));

import * as roomsApi from "../api/rooms";
import { useRoomStore } from "./roomStore";

const room = (id: string, sortOrder: number): Room =>
  ({ id, sortOrder, tags: [] }) as unknown as Room;

describe("roomStore ordering", () => {
  afterEach(() => {
    useRoomStore.setState({ rooms: [], reorderBusy: false });
    vi.resetAllMocks();
  });

  it("updates optimistically and adopts the authoritative response", async () => {
    const initial = [room("a", 0), room("b", 1), room("c", 2)];
    const authoritative = [room("c", 0), room("a", 1), room("b", 2)];
    vi.mocked(roomsApi.reorderRooms).mockResolvedValue(authoritative);
    useRoomStore.setState({ rooms: initial });

    const pending = useRoomStore.getState().reorderRooms(["c", "a", "b"]);
    expect(useRoomStore.getState().rooms.map((item) => item.id)).toEqual([
      "c",
      "a",
      "b",
    ]);
    expect(useRoomStore.getState().reorderBusy).toBe(true);
    await pending;
    expect(useRoomStore.getState().rooms.map((item) => item.id)).toEqual([
      "c",
      "a",
      "b",
    ]);
    expect(useRoomStore.getState().reorderBusy).toBe(false);
  });

  it("reloads the server order after a save failure", async () => {
    const initial = [room("a", 0), room("b", 1), room("c", 2)];
    vi.mocked(roomsApi.reorderRooms).mockRejectedValue(new Error("offline"));
    vi.mocked(roomsApi.fetchRooms).mockResolvedValue(initial);
    useRoomStore.setState({ rooms: initial });

    await expect(
      useRoomStore.getState().reorderRooms(["c", "a", "b"]),
    ).rejects.toThrow("offline");
    expect(useRoomStore.getState().rooms.map((item) => item.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("keeps order when a room update arrives", () => {
    useRoomStore.setState({ rooms: [room("b", 0), room("a", 1)] });
    useRoomStore
      .getState()
      .upsertRoom({ ...room("a", 99), displayName: "updated" });
    expect(useRoomStore.getState().rooms.map((item) => item.id)).toEqual([
      "b",
      "a",
    ]);
    expect(useRoomStore.getState().rooms[1]!.sortOrder).toBe(1);
  });

  it("merges live recording changes into an older list without changing snapshot order", async () => {
    const updatedAt = "2026-12-09T08:00:00.000Z";
    const idle = { ...room("a", 0), monitorState: "idle" as const, updatedAt };
    const recording = {
      ...idle,
      monitorState: "recording" as const,
      activeRecording: { recordingId: "rec-1", startedAt: updatedAt },
      sortOrder: 99,
    };
    let resolveList!: (rooms: Room[]) => void;
    vi.mocked(roomsApi.fetchRooms).mockReturnValue(new Promise((resolve) => {
      resolveList = resolve;
    }));
    useRoomStore.setState({ rooms: [idle, room("b", 1)] });

    const pending = useRoomStore.getState().fetchRooms(true);
    await Promise.resolve();
    useRoomStore.getState().upsertRoom(recording);
    resolveList([room("b", 0), { ...idle, sortOrder: 1 }]);
    await pending;

    expect(useRoomStore.getState().rooms).toMatchObject([
      { id: "b", sortOrder: 0 },
      { id: "a", sortOrder: 1, monitorState: "recording", activeRecording: recording.activeRecording },
    ]);
  });

  it("keeps a newer HTTP snapshot when a buffered room update is older", async () => {
    const older = { ...room("a", 0), monitorState: "recording" as const, updatedAt: "2026-12-09T08:00:00.000Z" };
    const newer = { ...older, monitorState: "idle" as const, updatedAt: "2026-12-09T08:00:01.000Z" };
    let resolveList!: (rooms: Room[]) => void;
    vi.mocked(roomsApi.fetchRooms).mockReturnValue(new Promise((resolve) => {
      resolveList = resolve;
    }));
    useRoomStore.setState({ rooms: [older] });

    const pending = useRoomStore.getState().fetchRooms(true);
    await Promise.resolve();
    useRoomStore.getState().upsertRoom(older);
    resolveList([newer]);
    await pending;

    expect(useRoomStore.getState().rooms[0]).toMatchObject({
      monitorState: "idle",
      updatedAt: newer.updatedAt,
    });
  });
});
