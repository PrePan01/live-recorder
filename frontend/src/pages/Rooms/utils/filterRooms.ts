import type { Room } from "../../../types/room";

interface RoomFilters {
  keyword: string;
  platform?: string;
  state?: string;
  favOnly: boolean;
  autoRecordOnly: boolean;
  globalAutoRecord?: boolean;
  filterTagIds: string[];
}

export function filterRooms(
  rooms: Room[],
  {
    keyword,
    platform,
    state,
    favOnly,
    autoRecordOnly,
    globalAutoRecord,
    filterTagIds,
  }: RoomFilters,
) {
  const kw = keyword.trim().toLowerCase();
  const tags = filterTagIds.length ? new Set(filterTagIds) : null;
  if (!kw && !platform && !state && !favOnly && !autoRecordOnly && !tags) {
    return rooms;
  }

  return rooms.filter((room) => {
    if (platform && room.platform !== platform) return false;
    if (state && room.monitorState !== state) return false;
    if (favOnly && !room.favorited) return false;
    if (
      autoRecordOnly &&
      !(room.effective?.autoRecord.value ?? room.autoRecord ?? globalAutoRecord)
    ) {
      return false;
    }
    if (tags && !room.tags.some((tag) => tags.has(tag.id))) return false;
    return (
      !kw ||
      room.displayName.toLowerCase().includes(kw) ||
      room.url.toLowerCase().includes(kw)
    );
  });
}
