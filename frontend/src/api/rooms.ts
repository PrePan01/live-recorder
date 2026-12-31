import { baseUrl, http } from "./client";
import type { Room, RoomCreateInput, RoomUpdateInput } from "../types/room";
import { guessPlatform } from "../utils/room/roomPlatform";

export async function fetchRooms(signal?: AbortSignal): Promise<Room[]> {
  const { data } = await http.get<{ rooms: Room[] }>("/rooms", { signal });
  return data.rooms;
}

export async function reorderRooms(roomIds: string[]): Promise<Room[]> {
  const { data } = await http.put<{ rooms: Room[] }>("/rooms/order", {
    roomIds,
  });
  return data.rooms;
}

export async function createRoom(input: RoomCreateInput): Promise<Room> {
  const { data } = await http.post<{ room: Room }>("/rooms", input,
    guessPlatform(input.url) === "youtube" ? { timeout: 90_000 } : guessPlatform(input.url) === "xiaohongshu" ? { timeout: 30_000 } : undefined);
  return data.room;
}

export interface BatchRoomResult {
  succeeded: Room[];
  failed: Array<{ url: string; reason: string }>;
}

export async function batchCreateRooms(
  urls: string[],
): Promise<BatchRoomResult> {
  const timeout = 10_000 + urls.reduce((total, url) => total + (guessPlatform(url) === 'youtube' ? 90_000 : guessPlatform(url) === 'xiaohongshu' ? 30_000 : 0), 0);
  const { data } = await http.post<BatchRoomResult>("/rooms/batch", { urls }, { timeout });
  return data;
}

export async function updateRoom(
  id: string,
  input: RoomUpdateInput,
): Promise<Room> {
  const { data } = await http.patch<{ room: Room }>(`/rooms/${id}`, input,
    input.url && guessPlatform(input.url) === "youtube" ? { timeout: 90_000 } : input.url && guessPlatform(input.url) === "xiaohongshu" ? { timeout: 30_000 } : undefined);
  return data.room;
}

export async function deleteRoom(id: string): Promise<void> {
  await http.delete(`/rooms/${id}`);
}

export async function setRoomEnabled(
  id: string,
  enabled: boolean,
): Promise<Room> {
  const { data } = await http.patch<{ room: Room }>(`/rooms/${id}/enable`, {
    enabled,
  });
  return data.room;
}

export async function setRoomFavorite(
  id: string,
  favorited: boolean,
): Promise<Room> {
  const { data } = await http.patch<{ room: Room }>(`/rooms/${id}/favorite`, {
    favorited,
  });
  return data.room;
}

export async function checkRoomNow(id: string): Promise<void> {
  await http.post(`/rooms/${id}/check`, undefined, { timeout: 90_000 });
}

export async function checkPreviewEnded(id: string, signal: AbortSignal): Promise<boolean> {
  const { data } = await http.post<{ ended: boolean }>(
    `/rooms/${encodeURIComponent(id)}/preview-status`, undefined, { signal, timeout: 6_000 },
  );
  return data.ended === true;
}

/** 提交全部启用直播间的开播检测；相同的在途批次会被后端合并。 */
export async function checkEnabledRooms(): Promise<{
  queued: number;
  alreadyRunning: boolean;
}> {
  const { data } = await http.post<{
    queued: number;
    alreadyRunning: boolean;
  }>("/rooms/check-enabled");
  return data;
}

export async function startRoomRecording(
  id: string,
  origin?: "floating",
): Promise<void> {
  await http.post(
    `/rooms/${id}/start-recording`,
    origin ? { origin } : undefined,
    { timeout: 90_000 },
  );
}

export async function setDelayedStop(id: string, recordingId: string, minutes: number | null) {
  const { data } = await http.post<{ scheduledStopAt: string | null }>(
    `/rooms/${id}/delayed-stop`, { recordingId, minutes },
  );
  return data.scheduledStopAt;
}

export async function stopRecording(id: string): Promise<void> {
  await http.post(`/rooms/${id}/stop-recording`);
}

export async function stopAllRecordings(): Promise<{
  stopped: string[];
  failed: string[];
}> {
  const { data } = await http.post<{ stopped: string[]; failed: string[] }>(
    "/rooms/stop-recording-all",
  );
  return data;
}

export interface HighlightBufferStatus {
  enabled: boolean;
  availableSeconds: number;
  maxSeconds: number;
  accepting: boolean;
  disabledReason?: "slow_disk" | "write_error";
}

export async function enableHighlightBuffer(
  id: string,
): Promise<HighlightBufferStatus> {
  const { data } = await http.post<{ highlight: HighlightBufferStatus }>(
    `/rooms/${id}/highlight-buffer`,
  );
  return data.highlight;
}

export async function disableHighlightBuffer(id: string): Promise<void> {
  await http.delete(`/rooms/${id}/highlight-buffer`);
}

export async function clearHighlightBuffer(id: string): Promise<void> {
  await http.post(`/rooms/${id}/highlight-buffer/clear`);
}

export async function fetchHighlightBufferStatus(
  id: string,
): Promise<HighlightBufferStatus> {
  const { data } = await http.get<{ highlight: HighlightBufferStatus }>(
    `/rooms/${id}/highlight-buffer`,
  );
  return data.highlight;
}

export async function exportHighlight(
  id: string,
  lookbackSeconds: number,
): Promise<{ recordingId: string; availableSeconds: number }> {
  const { data } = await http.post<{
    highlight: { recordingId: string; availableSeconds: number };
  }>(`/rooms/${id}/highlights`, { lookbackSeconds });
  return data.highlight;
}

export interface RoomStats {
  roomId: string;
  days: number;
  totalRecordings: number;
  totalBytes: number;
  successRate: number;
  completed: number;
  failed: number;
  lastCheckedAt: string | null;
  lastError: Record<string, unknown> | null;
  byDay: Array<{ date: string; count: number; bytes: number }>;
}

export interface RoomInsight {
  refreshAt?: number;
  sorting?: {
    lastRecordedAt: string | null;
    lastLiveAt: string | null;
    totalDurationMs: number;
    totalRecordings: number;
  };
  totalRecordings: number;
  totalBytes: number;
  successRate: number;
  completed: number;
  failed: number;
  prediction: {
    kind: "unavailable" | "observation" | "typical" | "next";
    basis: "daily" | "weekday" | "day_type" | "interval" | "all" | null;
    intervalDays?: number | null;
    intervalDaysMax?: number | null;
    nextDate: string | null;
    startTimestamp?: string | null;
    windowStartTimestamp?: string | null;
    windowEndTimestamp?: string | null;
    rawLikelihood?: "high" | "medium" | "low" | null;
    probabilityKnown?: boolean;
    accuracy?: "high" | "fairly_high" | "medium" | "fairly_low" | "low" | null;
    coverageDays?: number;
    timeSource?: "platform" | "detected" | "recording" | "mixed" | null;
    sampleCount: number;
    timeGranularity: "exact" | "quarter_hour" | "approximate" | "period" | null;
    windowStart: string | null;
    windowEnd: string | null;
    slots: Array<{
      startAt: string;
      endAt: string;
      likelihood: "high" | "medium" | "low";
      probabilityKnown?: boolean;
    }>;
    todayProbability: "high" | "medium" | "low" | null;
    likelihood: "high" | "medium" | "low" | null;
    lastRecordedAt: string | null;
    lastRecordedTimestamp?: string | null;
    lastRecordedQuality?: "platform" | "transition" | "initial_live" | "legacy";
    nextDateEnd?: string | null;
    typicalDayType?: string | null;
    recentObservations: Array<{
      time: string;
      quality: "platform" | "transition" | "initial_live" | "legacy";
    }>;
    startAt: string | null;
    endAt: string | null;
    confidence: "high" | "medium" | "low" | null;
    basedOnDays: number;
    notice: string | null;
  };
}

export function insightBatches(roomIds: string[]) {
  const ids = [...new Set(roomIds)];
  return Array.from(
    { length: Math.ceil(ids.length / 100) },
    (_, index) => ids.slice(index * 100, (index + 1) * 100),
  );
}

export async function fetchRoomInsights(
  roomIds: string[],
  signal?: AbortSignal,
): Promise<Record<string, RoomInsight>> {
  const batches = insightBatches(roomIds);
  const responses = await Promise.all(
    batches.map(async (batch) => {
      const { data } = await http.post<{
        insights: Record<string, RoomInsight>;
      }>("/rooms/insights/batch", { roomIds: batch }, { signal });
      return data.insights;
    }),
  );
  return Object.assign({}, ...responses);
}

export async function fetchRoomStats(id: string): Promise<RoomStats> {
  const { data } = await http.get<RoomStats>(`/rooms/${id}/stats`);
  return data;
}

export function liveCoverSrc(roomId: string, coverUrl: string): string {
  return `${baseUrl()}/rooms/${encodeURIComponent(roomId)}/cover?v=${encodeURIComponent(coverUrl)}`;
}

export async function saveLiveCover(
  room: Room,
): Promise<"saved" | "cancelled" | "downloaded"> {
  const { data } = await http.post<{
    saved: boolean;
    reason: "cancelled" | "no-dialog" | null;
  }>(`/rooms/${encodeURIComponent(room.id)}/cover/save`, undefined, {
    timeout: 0,
  });
  if (data.saved) return "saved";
  if (data.reason !== "no-dialog") return "cancelled";
  const response = await http.get<Blob>(
    `/rooms/${encodeURIComponent(room.id)}/cover?download=1`,
    { responseType: "blob" },
  );
  const disposition = response.headers["content-disposition"] as
    string | undefined;
  const filename = disposition?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const url = URL.createObjectURL(response.data);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename
    ? decodeURIComponent(filename)
    : `${room.displayName}-直播封面`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return "downloaded";
}
