import type { LiveStatus, Room } from "../../types/room";

export type DisplayLiveStatus = LiveStatus | "checking" | null;

// Keep the last observation for filtering, counts and ongoing previews.
export function monitorLiveStatus(
  room: Pick<Room, "monitorState" | "lastLiveStatus">,
  manualCheck = false,
): DisplayLiveStatus {
  return manualCheck || room.monitorState === "checking"
    ? "checking"
    : room.lastLiveStatus;
}

const labels: Record<NonNullable<DisplayLiveStatus>, string> = {
  checking: "检测中",
  unknown: "状态未知",
  live: "直播中",
  offline: "未开播",
  restricted: "受限",
};

export function liveStatusText(status: DisplayLiveStatus) {
  return status ? labels[status] : "待检测";
}

// The API retains the last broadcast for automatic recording and notifications.
// A checking event, an edit or a failed request cannot confirm that broadcast.
export function awaitingLiveStatus(room: Room, resumedAt: number): boolean {
  if (!room.enabled || room.activeRecording) return false;
  const at = room.liveStatusObservedAt;
  if (at === undefined) return false; // Older service without session metadata.
  if (at === null) return true;
  // Only assess missed checks on resume. A normal poll must not make an
  // already confirmed live room blink while the new request is in flight.
  const interval =
    room.effective?.checkIntervalSec.value ?? room.checkIntervalSec;
  return !!interval && resumedAt - at > 2 * interval * 1000;
}

export function roomForDisplay(room: Room, resumedAt: number): Room {
  if (!awaitingLiveStatus(room, resumedAt)) return room;
  const status = room.monitorState === "failed" ? "unknown" : null;
  if (
    room.lastLiveStatus === status &&
    !room.currentStreamTitle &&
    !room.liveCoverUrl &&
    !room.availableQualities?.length
  )
    return room;
  return {
    ...room,
    lastLiveStatus: status,
    currentStreamTitle: null,
    liveCoverUrl: null,
    availableQualities: [],
  };
}
