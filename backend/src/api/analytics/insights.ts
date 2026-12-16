import {
  calculateLivePrediction,
  recordingCoverageIntervals,
  recordingFallbackEvents,
  type LivePrediction,
} from "../../core/live-prediction.js";

import type { AnalyticsContext } from "./queries.js";
const WEEK_MS = 7 * 86400000;
const HISTORY_MS = 60 * 86400000;

export interface RoomInsight {
  refreshAt: number;
  sorting: {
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
  prediction: LivePrediction;
}

export function roomInsights(
  services: AnalyticsContext,
  roomIds: string[],
  cancelled?: () => boolean,
) {
  const now = services.clock.now();
  const nowIso = new Date(now).toISOString();
  const midnight = new Date(now).setHours(24, 0, 0, 0);
  const from7 = new Date(now - WEEK_MS).toISOString();
  const from60 = new Date(now - HISTORY_MS).toISOString();
  const {
    rows,
    liveEvents,
    historicalRecordings,
    recordingTotals,
    liveTotals,
    calibrationProfiles,
    coverage,
    recordingSessions,
  } = services.db.transaction(() => {
    const placeholders = roomIds.map(() => "?").join(",");
    const rows = services.db
      .prepare(
        `SELECT room_id, state, file_size_bytes, started_at, ended_at, stream_session_id FROM recordings WHERE room_id IN (${placeholders}) AND started_at >= ?`,
      )
      .all(...roomIds, from60) as Array<{
      room_id: string;
      state: string;
      file_size_bytes: number | null;
      started_at: string;
      ended_at: string | null;
      stream_session_id: string | null;
    }>;
    const liveEvents = services.liveEvents.listForRooms(roomIds, from60);
    liveEvents.push(
      ...services.liveEvents
        .latestForRooms(roomIds, nowIso)
        .filter((event) => event.detectedAt < from60),
    );
    // 历史录制只补最后一个起点，预测仍然只使用 60 天内的样本。
    const historicalRecordings = services.db
      .prepare(
        `
      SELECT room_id AS roomId, MAX(started_at) AS startedAt FROM (
        SELECT room_id, started_at FROM recordings WHERE room_id IN (${placeholders}) AND started_at <= ?
        UNION ALL
        SELECT room_id, started_at FROM prediction_recording_sessions WHERE room_id IN (${placeholders}) AND started_at <= ?
      ) GROUP BY room_id
    `,
      )
      .all(...roomIds, nowIso, ...roomIds, nowIso) as Array<{
      roomId: string;
      startedAt: string;
    }>;
    // Sorting uses all retained history, independently of seven-day card stats.
    const recordingTotals = services.db
      .prepare(
        `SELECT room_id,
      MAX(started_at) AS lastRecordedAt, COUNT(*) AS totalRecordings,
      COALESCE(SUM(CASE WHEN ended_at IS NOT NULL THEN
        MAX(0, CAST(ROUND((julianday(ended_at) - julianday(started_at)) * 86400000.0) AS INTEGER))
        ELSE 0 END), 0) AS totalDurationMs
      FROM recordings WHERE room_id IN (${placeholders}) GROUP BY room_id`,
      )
      .all(...roomIds) as Array<{
      room_id: string;
      lastRecordedAt: string;
      totalRecordings: number;
      totalDurationMs: number;
    }>;
    // Legacy/manual checks may have a persisted cycle without an event. Only
    // use that boundary when newer than the observations, so a matching event's
    // platform opening time is not replaced by the later local detection time.
    const liveTotals = services.db
      .prepare(
        `SELECT rooms.id AS room_id,
      CASE WHEN rooms.live_started_at IS NOT NULL AND
        (history.lastDetectedAt IS NULL OR julianday(rooms.live_started_at) > julianday(history.lastDetectedAt))
        THEN rooms.live_started_at ELSE history.lastLiveAt END AS lastLiveAt
      FROM rooms LEFT JOIN (
        SELECT room_id, MAX(detected_at) AS lastDetectedAt,
          MAX(COALESCE(platform_started_at, detected_at)) AS lastLiveAt
        FROM live_events WHERE room_id IN (${placeholders}) GROUP BY room_id
      ) AS history ON history.room_id = rooms.id
      WHERE rooms.id IN (${placeholders})`,
      )
      .all(...roomIds, ...roomIds) as Array<{
      room_id: string;
      lastLiveAt: string | null;
    }>;
    const calibrationProfiles = services.predictionCalibration.profiles(
      roomIds,
      localDateFromMs(now - HISTORY_MS),
    );
    const coverage = services.predictionCalibration.intervals(roomIds, from60);
    // 录制起点是预测的弱证据：本机录制历史 + 随配置导入的录制起点证据，合并后再去重。
    const recordingSessions = services.predictionCalibration.recordingSessions(
      roomIds,
      from60,
    );
    return {
      rows,
      liveEvents,
      historicalRecordings,
      recordingTotals,
      liveTotals,
      calibrationProfiles,
      coverage,
      recordingSessions,
    };
  })();
  const historicalRecordingByRoom = new Map(
    historicalRecordings
      .filter((record) => record.startedAt < from60)
      .map((record) => [record.roomId, record]),
  );
  const totalsByRoom = new Map(
    recordingTotals.map((row) => [row.room_id, row]),
  );
  const latestLiveByRoom = new Map(
    liveTotals.map((row) => [row.room_id, row.lastLiveAt]),
  );
  const grouped = new Map(roomIds.map((id) => [id, [] as typeof rows]));
  const eventsByRoom = new Map(
    roomIds.map((id) => [id, [] as typeof liveEvents]),
  );
  for (const row of rows) grouped.get(row.room_id)?.push(row);
  for (const event of liveEvents) eventsByRoom.get(event.roomId)?.push(event);
  const insights: Record<string, RoomInsight> = {};
  for (const id of roomIds) {
    if (cancelled?.()) throw new Error("Cancelled");
    const records = grouped.get(id) ?? [];
    const events = eventsByRoom.get(id) ?? [];
    const week = records.filter((record) => record.started_at >= from7);
    const completed = week.filter(
      (record) => record.state === "completed",
    ).length;
    const failed = week.filter((record) => record.state === "failed").length;
    // Inclusive rolling cutoffs expire one millisecond after the boundary.
    let refreshAt = midnight;
    const onBoundary = (at: number) => {
      if (at > now && at < refreshAt) refreshAt = at;
    };
    const expire = (iso: string, windowMs = HISTORY_MS) => {
      const at = Date.parse(iso);
      onBoundary(at);
      onBoundary(at + windowMs + 1);
    };
    // Only the earliest retained start can leave each SQL range first.
    const earliestStart = (rows: typeof records) =>
      rows.reduce(
        (min, row) => (row.started_at < min ? row.started_at : min),
        rows[0]!.started_at,
      );
    if (week.length) expire(earliestStart(week), WEEK_MS);
    if (records.length) expire(earliestStart(records));
    for (const row of records) {
      if (row.started_at > nowIso) onBoundary(Date.parse(row.started_at));
    }
    for (const row of recordingSessions.get(id) ?? []) expire(row.startedAt);
    for (const event of events) expire(event.detectedAt);
    for (const range of coverage.get(id) ?? []) expire(range.endAt);
    insights[id] = {
      refreshAt,
      sorting: {
        lastRecordedAt: totalsByRoom.get(id)?.lastRecordedAt ?? null,
        lastLiveAt: latestLiveByRoom.get(id) ?? null,
        totalDurationMs: totalsByRoom.get(id)?.totalDurationMs ?? 0,
        totalRecordings: totalsByRoom.get(id)?.totalRecordings ?? 0,
      },
      totalRecordings: week.length,
      totalBytes: week.reduce(
        (sum, record) => sum + (record.file_size_bytes ?? 0),
        0,
      ),
      completed,
      failed,
      successRate:
        completed + failed === 0
          ? 100
          : Math.round((completed / (completed + failed)) * 100),
      prediction: calculateLivePrediction({
        roomId: id,
        onBoundary,
        events,
        fallbackEvents: recordingFallbackEvents([
          ...records.map((record) => ({
            startedAt: record.started_at,
            streamSessionId: record.stream_session_id,
          })),
          ...(recordingSessions.get(id) ?? []),
          ...(historicalRecordingByRoom.has(id)
            ? [historicalRecordingByRoom.get(id)!]
            : []),
        ]),
        now,
        generatedAt: services.clock.iso(),
        calibration: calibrationProfiles.get(id),
        // 录制期间主播已在播，不会再有新开播：把它当作覆盖证据，
        // 否则开着自动录制的房间会因为轮询暂停而丢掉这段判定。
        coverage: [
          ...(coverage.get(id) ?? []),
          ...recordingCoverageIntervals(
            records.map((record) => ({
              startedAt: record.started_at,
              endedAt: record.ended_at,
            })),
            now,
          ),
        ],
      }),
    };
    const { windowStartTimestamp, windowEndTimestamp } =
      insights[id].prediction;
    if (windowStartTimestamp) onBoundary(Date.parse(windowStartTimestamp));
    if (windowEndTimestamp) onBoundary(Date.parse(windowEndTimestamp) + 1);
    insights[id].refreshAt = refreshAt;
  }
  return { insights, generatedAt: services.clock.iso() };
}
/**
 * 检测观测优先；旧录像低权重补充未被检测记录覆盖的日期。
 */
export function livePrediction(
  services: AnalyticsContext,
  roomId: string,
): LivePrediction {
  return calculateLivePrediction(
    services.db.transaction(() => predictionInput(services, roomId))(),
  );
}

export function predictExistingRoom(
  services: AnalyticsContext,
  roomId: string,
) {
  const input = services.db.transaction(() => {
    if (!services.db.prepare("SELECT 1 FROM rooms WHERE id = ?").get(roomId))
      return null;
    return predictionInput(services, roomId);
  })();
  return input && calculateLivePrediction(input);
}

function predictionInput(services: AnalyticsContext, roomId: string) {
  const from = new Date(
    services.clock.now() - 60 * 24 * 60 * 60 * 1000,
  ).toISOString();
  const events = services.liveEvents.list(roomId, from);
  const recordings = services.recordings.list({
    roomId,
    pageSize: 100,
    dateFrom: from,
  }).items;
  return {
    roomId,
    events,
    fallbackEvents: recordingFallbackEvents(recordings),
    now: services.clock.now(),
    generatedAt: services.clock.iso(),
    calibration: services.predictionCalibration
      .profiles(
        [roomId],
        localDateFromMs(services.clock.now() - 60 * 24 * 60 * 60 * 1000),
      )
      .get(roomId),
    // 录制期间主播已在播：把录制区间并入覆盖证据，避免轮询暂停被当成"没盯着"。
    // 直接查而不是用已加载的 recordings 列表（有 100 条上限，会被截断）。
    coverage: [
      ...(services.predictionCalibration
        .intervals([roomId], from)
        .get(roomId) ?? []),
      ...recordingCoverageIntervals(
        services.db
          .prepare(
            "SELECT started_at AS startedAt, ended_at AS endedAt FROM recordings WHERE room_id = ? AND started_at >= ? ORDER BY started_at",
          )
          .all(roomId, from) as Array<{
          startedAt: string;
          endedAt: string | null;
        }>,
        services.clock.now(),
      ),
    ],
  };
}

function localDateFromMs(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
