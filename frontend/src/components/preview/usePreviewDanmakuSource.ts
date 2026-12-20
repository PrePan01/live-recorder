import { useMemo, useState } from "react";
import { fetchPreviewDanmakuListPage } from "../../api/danmaku";
import { createRecordingPreviewListReader } from "../../api/danmakuListSession";
import type { DanmakuStatus } from "../../types/danmaku";

/** 列表始终可用。独立的录制采集器启动后，才切换到文件并拼接开录前的缓存。 */
export function usePreviewDanmakuSource(
  roomId: string,
  recordingId: string | undefined,
  status: DanmakuStatus | null,
) {
  const savedId = status?.recordingId === recordingId ? recordingId : undefined;
  const [cacheRoom, setCacheRoom] = useState<string>();
  const keepCacheLease = !savedId || cacheRoom === roomId;
  const nextRoom = keepCacheLease ? roomId : undefined;
  if (cacheRoom !== nextRoom) setCacheRoom(nextRoom);

  return useMemo(() => ({
    listId: savedId ?? `preview:${roomId}:${recordingId ?? ""}`,
    previewOnly: !savedId,
    keepCacheLease,
    reader(token?: string) {
      // null 等待预览订阅建立，undefined 仅供已保存的录制使用默认文件读取器。
      if (!token || !keepCacheLease) return savedId ? undefined : null;
      const readCache = (cursor: string, signal: AbortSignal) =>
        fetchPreviewDanmakuListPage(roomId, token, cursor, signal);
      return savedId ? createRecordingPreviewListReader(savedId, readCache) : readCache;
    },
  }), [roomId, recordingId, savedId, keepCacheLease]);
}
