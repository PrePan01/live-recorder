import { retryableLazy } from "../../routes/retryableLazy";
import { Suspense, useEffect } from "react";
import { useRoomStore } from "../../stores/roomStore";
import { useSettingsStore } from "../../stores/settingsStore";
import type { Recording } from "../../types/recording";
import { roomSavesDanmaku } from "../../utils/room/roomDanmaku";
import RouteLoading from "../RouteLoading";

const DanmakuPlayerModal = retryableLazy(async () => ({
  default: (await import("./DanmakuPlayerModal")).DanmakuPlayerModal,
}));

export function RecordingPlaybackModal({
  recording,
  initialSecond,
  onClose,
}: {
  recording: Recording;
  initialSecond?: number;
  onClose: () => void;
}) {
  const rooms = useRoomStore((state) => state.rooms);
  const room = rooms.find((item) => item.id === recording.roomId);
  const globalDanmakuEnabled = useSettingsStore(
    (state) => state.settings?.danmaku?.enabled ?? false,
  );
  const roomsLoaded = rooms.length > 0;

  useEffect(() => {
    if (roomsLoaded || !globalDanmakuEnabled) return;
    const controller = new AbortController();
    void useRoomStore.getState()
      .fetchRooms(false, controller.signal)
      .catch(() => undefined);
    return () => controller.abort();
  }, [roomsLoaded, globalDanmakuEnabled]);

  return (
    <Suspense fallback={<RouteLoading label="正在加载弹幕播放器" />}>
      <DanmakuPlayerModal
        key={`${recording.id}:${initialSecond}`}
        recordingId={recording.id}
        platform={recording.platform}
        durationSeconds={(recording.metadata?.durationMs ?? 0) / 1000}
        roomId={recording.roomId}
        title={recording.streamTitle || recording.roomName}
        filePath={recording.filePath ?? undefined}
        hasDanmaku={recording.hasDanmaku ?? (recording.danmakuCount ?? 0) > 0}
        savesDanmaku={roomSavesDanmaku(room, globalDanmakuEnabled)}
        initialSecond={initialSecond}
        onClose={onClose}
      />
    </Suspense>
  );
}
