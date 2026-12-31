import { AppError } from '../../types/error.js';
import { isPlatform, type Platform } from '../../types/room.js';
import type { Services } from '../../core/services.js';

interface RecordingArchiveEntry {
  id: string;
  startedAt: string;
  endedAt: string | null;
  streamSessionId: string | null;
  streamTitle: string;
  roomName: string;
  state: 'completed' | 'failed';
  fileSizeBytes: number;
  retryCount: number;
  quality: string | null;
  integrity: string | null;
  createdAt: string;
}

export interface RecordingArchive {
  /** 房间内部 ID 在不同安装间不稳定，因此使用 platform+url 重新归属。 */
  rooms: Array<{ platform: Platform; url: string; recordings: RecordingArchiveEntry[] }>;
}

export interface RecordingImportSummary {
  matchedRooms: number;
  skippedRooms: number;
  recordings: number;
}

function validMoment(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
    ? new Date(Date.parse(value)).toISOString()
    : null;
}

/** 导出已结束录制的元数据；录像文件路径不跨机器搬运。 */
export function exportRecordingArchive(services: Services): RecordingArchive {
  const byRoom = new Map(
    services.rooms.list().map((room) => [
      room.id,
      { platform: room.platform, url: room.url, recordings: [] as RecordingArchiveEntry[] },
    ]),
  );
  const rows = services.db
    .prepare(
      `SELECT id, room_id AS roomId, started_at AS startedAt, ended_at AS endedAt,
              stream_session_id AS streamSessionId, stream_title AS streamTitle,
              room_name AS roomName, state, file_size_bytes AS fileSizeBytes,
              retry_count AS retryCount, quality, integrity, created_at AS createdAt
       FROM recordings WHERE state IN ('completed', 'failed') ORDER BY started_at, id`,
    )
    .all() as Array<RecordingArchiveEntry & { roomId: string }>;
  for (const row of rows) {
    const room = byRoom.get(row.roomId);
    if (!room) continue;
    room.recordings.push({
      id: row.id,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      streamSessionId: row.streamSessionId,
      streamTitle: row.streamTitle ?? '',
      roomName: row.roomName ?? '',
      state: row.state,
      fileSizeBytes: Math.max(0, row.fileSizeBytes ?? 0),
      retryCount: Math.max(0, row.retryCount ?? 0),
      quality: row.quality ?? null,
      integrity: row.integrity ?? null,
      createdAt: row.createdAt,
    });
  }
  return { rooms: [...byRoom.values()].filter((room) => room.recordings.length > 0) };
}

/** 恢复历史元数据。保留源 recording ID，使重复导入同一备份保持幂等。 */
export function importRecordingArchive(services: Services, input: unknown, verifiedIds: Set<string>, persistedRoomUrl: (services: Services, platform: string, url: string) => string): RecordingImportSummary {
  const summary: RecordingImportSummary = { matchedRooms: 0, skippedRooms: 0, recordings: 0 };
  const groups = (input as RecordingArchive | null)?.rooms;
  if (!Array.isArray(groups)) return summary;
  const roomsByUrl = new Map(services.rooms.list().map((room) => [`${room.platform}|${room.url}`, room]));
  const insert = services.db.prepare(
    `INSERT INTO recordings
      (id, room_id, room_name, platform, stream_session_id, stream_title, state,
       started_at, ended_at, file_size_bytes, retry_count, quality, integrity, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
  );
  const existing = services.db.prepare('SELECT room_id, started_at, state, stream_session_id FROM recordings WHERE id=?');
  services.db.transaction(() => {
    for (const group of groups) {
      if (!group || !isPlatform(group.platform) || typeof group.url !== 'string') continue;
      const room = roomsByUrl.get(`${group.platform}|${persistedRoomUrl(services, group.platform, group.url)}`);
      if (!room) {
        summary.skippedRooms += 1;
        continue;
      }
      summary.matchedRooms += 1;
      if (!Array.isArray(group.recordings)) continue;
      for (const record of group.recordings) {
        const startedAt = validMoment(record?.startedAt);
        const endedAt = record?.endedAt === null ? null : validMoment(record?.endedAt);
        if (
          typeof record?.id !== 'string' ||
          record.id.length === 0 ||
          !startedAt ||
          (record.endedAt !== null && !endedAt) ||
          (record.state !== 'completed' && record.state !== 'failed')
        ) continue;
        const fileSizeBytes = typeof record.fileSizeBytes === 'number' && Number.isFinite(record.fileSizeBytes)
          ? Math.max(0, Math.trunc(record.fileSizeBytes))
          : 0;
        const retryCount = typeof record.retryCount === 'number' && Number.isFinite(record.retryCount)
          ? Math.max(0, Math.trunc(record.retryCount))
          : 0;
        const inserted = insert.run(
          record.id,
          room.id,
          typeof record.roomName === 'string' ? record.roomName : room.displayName,
          room.platform,
          typeof record.streamSessionId === 'string' ? record.streamSessionId : null,
          typeof record.streamTitle === 'string' ? record.streamTitle : '',
          record.state,
          startedAt,
          endedAt,
          fileSizeBytes,
          retryCount,
          typeof record.quality === 'string' ? record.quality : null,
          typeof record.integrity === 'string' ? record.integrity : null,
          validMoment(record.createdAt) ?? startedAt,
        );
        if (inserted.changes > 0) summary.recordings += 1;
        else {
          const local = existing.get(record.id) as { room_id: string; started_at: string; state: string; stream_session_id: string | null };
          if (local.room_id !== room.id || validMoment(local.started_at) !== startedAt || local.state !== record.state ||
              (record.streamSessionId && local.stream_session_id && record.streamSessionId !== local.stream_session_id)) {
            throw new AppError('CONFIG_INVALID', '录制 ID 与本机记录冲突，未应用更改');
          }
        }
        verifiedIds.add(record.id);
      }
    }
  })();
  return summary;
}
