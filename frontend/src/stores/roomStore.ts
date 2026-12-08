import { create } from "./createStore";
import * as roomsApi from "../api/rooms";
import { setRoomTags } from "../api/tags";
import type { Room, RoomCreateInput, RoomUpdateInput } from "../types/room";

let roomsRequest: Promise<Room[]> | null = null;
let roomsRequestEpoch = -1;
let roomsEpoch = 0;
let roomsFetchedAt = 0;
const ROOMS_CACHE_MS = 30_000;

// A room mutation must not share a list request that started before the
// mutation. The old request may still be useful to its original callers, but
// its response is no longer authoritative for the current epoch.
const recordingRequests = new Map<string, Promise<void>>();
const roomWrites = new Map<string, Promise<void>>();

/** Serialize all policy edits, including writes from other pages and batch actions. */
function queueRoomWrite(id: string, write: () => Promise<void>): Promise<void> {
  const task = (roomWrites.get(id) ?? Promise.resolve()).catch(() => undefined).then(write);
  roomWrites.set(id, task);
  void task.finally(() => {
    if (roomWrites.get(id) === task) roomWrites.delete(id);
  }).catch(() => undefined);
  return task;
}

function invalidateRoomsRequest(): void {
  roomsEpoch += 1;
}

function normalizeRoom(room: Room): Room {
  return {
    ...room,
    favorited: room.favorited ?? false,
    autoRecord: room.autoRecord ?? null,
    danmakuEnabled: room.danmakuEnabled ?? null,
    checkIntervalSec: room.checkIntervalSec ?? null,
    quality: room.quality ?? null,
    recordingDirectory: room.recordingDirectory ?? null,
    liveNotificationEnabled: room.liveNotificationEnabled ?? false,
    liveEmailNotificationEnabled: room.liveEmailNotificationEnabled ?? false,
    lastLiveStatus: room.lastLiveStatus ?? null,
    liveCoverUrl: room.liveCoverUrl ?? null,
    currentStreamTitle: room.currentStreamTitle ?? null,
    availableQualities: room.availableQualities ?? [],
    activeRecording: room.activeRecording ?? null,
    tags: room.tags ?? [],
    uploadEnabled: room.uploadEnabled ?? null,
    titleSource: room.titleSource ?? null,
    titleUpdatedAt: room.titleUpdatedAt ?? null,
    titleFallbackUsed: room.titleFallbackUsed ?? false,
    sortOrder: room.sortOrder ?? Number.MAX_SAFE_INTEGER,
  };
}

/** Preserve unchanged records so a room-level SSE update does not re-render every card. */
function mergeRooms(current: Room[], incoming: Room[]): Room[] {
  const previous = new Map(current.map((room) => [room.id, room]));
  return incoming.map((room) => {
    const normalized = normalizeRoom(room);
    const old = previous.get(normalized.id);
    return old && JSON.stringify(old) === JSON.stringify(normalized)
      ? old
      : normalized;
  });
}

interface RoomState {
  rooms: Room[];
  loading: boolean;
  /** 房间级操作 loading（check/record/stop），键为 roomId */
  actingRoomId: string | null;
  actingAction: "check" | "record" | "stop" | null;
  reorderBusy: boolean;
  fetchRooms: (force?: boolean) => Promise<void>;
  addRoom: (input: RoomCreateInput) => Promise<Room>;
  batchAddRooms: (urls: string[]) => Promise<roomsApi.BatchRoomResult>;
  editRoom: (id: string, input: RoomUpdateInput) => Promise<void>;
  removeRoom: (id: string) => Promise<void>;
  toggleRoom: (id: string, enabled: boolean) => Promise<void>;
  favoriteRoom: (id: string, favorited: boolean) => Promise<void>;
  setAutoRecord: (id: string, value: boolean | null) => Promise<void>;
  setDanmakuEnabled: (id: string, value: boolean | null) => Promise<void>;
  setLiveNotification: (id: string, value: boolean) => Promise<void>;
  checkRoomNow: (id: string) => Promise<void>;
  startRoomRecording: (id: string) => Promise<void>;
  stopRoomRecording: (id: string) => Promise<void>;
  updateRoomTags: (id: string, tagIds: string[]) => Promise<void>;
  reorderRooms: (roomIds: string[]) => Promise<void>;
  upsertRoom: (room: Room) => void;
}

export const useRoomStore = create<RoomState>((set, get) => ({
  rooms: [],
  loading: false,
  actingRoomId: null,
  actingAction: null,
  reorderBusy: false,
  async fetchRooms(force = false) {
    if (
      !force &&
      get().rooms.length > 0 &&
      Date.now() - roomsFetchedAt < ROOMS_CACHE_MS
    )
      return;
    set({ loading: true });
    const epoch = roomsEpoch;
    try {
      if (!roomsRequest || roomsRequestEpoch !== roomsEpoch) {
        const request = roomsApi.fetchRooms();
        const wrapped = request.finally(() => {
          if (roomsRequest === wrapped) roomsRequest = null;
        });
        roomsRequest = wrapped;
        roomsRequestEpoch = roomsEpoch;
      }
      const rooms = await roomsRequest;
      // A mutation made while this response was in flight already updated the
      // precise room locally. Never overwrite it with an older list response.
      if (epoch === roomsEpoch) {
        roomsFetchedAt = Date.now();
        set((state) => ({
          rooms: mergeRooms(state.rooms, rooms),
          loading: false,
        }));
      } else set({ loading: false });
    } catch {
      set({ loading: false });
      throw new Error("fetchRooms failed");
    }
  },
  async addRoom(input) {
    const room = normalizeRoom(await roomsApi.createRoom(input));
    invalidateRoomsRequest();
    get().upsertRoom(room);
    return room;
  },
  async batchAddRooms(urls) {
    const res = await roomsApi.batchCreateRooms(urls);
    if (res.succeeded.length > 0) invalidateRoomsRequest();
    res.succeeded.forEach((room) => get().upsertRoom(normalizeRoom(room)));
    return res;
  },
  async editRoom(id, input) {
    return queueRoomWrite(id, async () => {
      invalidateRoomsRequest();
      get().upsertRoom(normalizeRoom(await roomsApi.updateRoom(id, input)));
    });
  },
  async removeRoom(id) {
    await roomsApi.deleteRoom(id);
    invalidateRoomsRequest();
    set((s) => ({ rooms: s.rooms.filter((r) => r.id !== id) }));
  },
  async toggleRoom(id, enabled) {
    return get().editRoom(id, { enabled });
  },
  async favoriteRoom(id, favorited) {
    invalidateRoomsRequest();
    get().upsertRoom(
      normalizeRoom(await roomsApi.setRoomFavorite(id, favorited)),
    );
  },
  async setAutoRecord(id, value) {
    return get().editRoom(id, { autoRecord: value });
  },
  async setDanmakuEnabled(id, value) {
    return get().editRoom(id, { danmakuEnabled: value });
  },
  async setLiveNotification(id, value) {
    return get().editRoom(id, { liveNotificationEnabled: value });
  },
  async checkRoomNow(id) {
    invalidateRoomsRequest();
    set({ actingRoomId: id, actingAction: "check" });
    try {
      const room = get().rooms.find((r) => r.id === id);
      if (room) {
        get().upsertRoom({
          ...room,
          monitorState: "checking",
          lastCheckedAt: new Date().toISOString(),
        });
      }
      await roomsApi.checkRoomNow(id);
    } finally {
      set({ actingRoomId: null, actingAction: null });
    }
  },
  startRoomRecording(id) {
    const pending = recordingRequests.get(id);
    if (pending) return pending;

    const task = (async () => {
    invalidateRoomsRequest();
    set({ actingRoomId: id, actingAction: "record" });
    try {
      await roomsApi.startRoomRecording(id);
      // 乐观更新只标状态，不伪造 recordingId：身份字段造假会毒化质量灯等按
      // 身份查询的下游（空串≠无主，取真值靠随后的强刷，SSE 校正作兜底）。
      const room = get().rooms.find((r) => r.id === id);
      if (room) {
        get().upsertRoom({
          ...room,
          monitorState: "recording",
          activeRecording: room.activeRecording,
        });
      }
      void get().fetchRooms(true).catch(() => undefined);
    } finally {
      set({ actingRoomId: null, actingAction: null });
    }
    })();
    recordingRequests.set(id, task);
    void task.then(
      () => recordingRequests.delete(id),
      () => recordingRequests.delete(id),
    );
    return task;
  },
  async stopRoomRecording(id) {
    invalidateRoomsRequest();
    set({ actingRoomId: id, actingAction: "stop" });
    try {
      await roomsApi.stopRecording(id);
    } finally {
      set({ actingRoomId: null, actingAction: null });
    }
  },
  async updateRoomTags(id, tagIds) {
    invalidateRoomsRequest();
    get().upsertRoom(normalizeRoom(await setRoomTags(id, tagIds)));
  },
  async reorderRooms(roomIds) {
    if (get().reorderBusy) return;
    const current = get().rooms;
    const byId = new Map(current.map((room) => [room.id, room]));
    if (
      roomIds.length !== current.length ||
      new Set(roomIds).size !== roomIds.length ||
      roomIds.some((id) => !byId.has(id))
    ) {
      throw new Error("invalid room order");
    }
    invalidateRoomsRequest();
    set({
      rooms: roomIds.map((id, index) => ({
        ...byId.get(id)!,
        sortOrder: index,
      })),
      reorderBusy: true,
    });
    try {
      const authoritative = await roomsApi.reorderRooms(roomIds);
      roomsFetchedAt = Date.now();
      set((state) => ({ rooms: mergeRooms(state.rooms, authoritative) }));
    } catch (error) {
      try {
        const authoritative = await roomsApi.fetchRooms();
        roomsFetchedAt = Date.now();
        set((state) => ({ rooms: mergeRooms(state.rooms, authoritative) }));
      } catch {
        // Keep the optimistic order when recovery itself cannot reach the service.
      }
      throw error;
    } finally {
      set({ reorderBusy: false });
    }
  },
  upsertRoom(room) {
    set((s) => {
      let norm = normalizeRoom(room);
      const idx = s.rooms.findIndex((r) => r.id === norm.id);
      if (idx === -1)
        return {
          rooms: [...s.rooms, norm].sort((a, b) => a.sortOrder - b.sortOrder),
        };
      // Room-level SSE updates can have been produced just before a reorder
      // committed. Preserve the store's authoritative array position/order
      // metadata so a late status frame cannot undo the user's sorting.
      norm = { ...norm, sortOrder: s.rooms[idx]!.sortOrder };
      if (JSON.stringify(s.rooms[idx]) === JSON.stringify(norm)) return s;
      const next = [...s.rooms];
      next[idx] = norm;
      return { rooms: next };
    });
  },
}));
