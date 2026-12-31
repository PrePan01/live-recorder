import type { Room } from "../../types/room";

export function roomSavesDanmaku(
  room: Pick<Room, "danmakuEnabled" | "effective"> | undefined,
  globalEnabled: boolean,
): boolean {
  if (!globalEnabled || !room) return false;
  return room.danmakuEnabled ?? room.effective?.danmakuEnabled?.value ?? true;
}
