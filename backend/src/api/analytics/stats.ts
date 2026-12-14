import type { Services } from "../../core/services.js";
import type { AnalyticsContext } from "./queries.js";
export const CACHE_TTL_MS = 5_000;

const DUR_MS_SQL = `CASE WHEN ended_at IS NOT NULL
  THEN MAX(0, CAST(ROUND((julianday(ended_at) - julianday(started_at)) * 86400000.0) AS INTEGER))
  ELSE 0 END`;

export type StatsOptions = {
  from: string;
  to: string;
  platform?: string;
  tagId?: string;
  roomId?: string;
};
export function aggregateStats(
  services: Services,
  opts: StatsOptions,
): unknown {
  const key = JSON.stringify(opts);
  const cache = services.statsCache;
  if (
    cache &&
    cache.key === key &&
    services.clock.now() - cache.cachedAt < CACHE_TTL_MS
  ) {
    return cache.body;
  }

  const body = computeStats(services, opts);
  services.statsCache = { key, cachedAt: services.clock.now(), body };
  return body;
}

export function computeStats(services: AnalyticsContext, opts: StatsOptions) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.platform) {
    where.push("platform = ?");
    params.push(opts.platform);
  }
  if (opts.roomId) {
    where.push("room_id = ?");
    params.push(opts.roomId);
  }
  if (opts.tagId) {
    const tagIds = opts.tagId.split(",");
    where.push(
      `room_id IN (SELECT room_id FROM room_tags WHERE tag_id IN (${tagIds.map(() => "?").join(",")}))`,
    );
    params.push(...tagIds);
  }
  where.push("started_at >= ?");
  params.push(opts.from);
  where.push("started_at <= ?");
  params.push(opts.to);
  const whereSql = `WHERE ${where.join(" AND ")}`;

  const db = services.db;

  const cubeRows = db
    .prepare(
      `SELECT substr(datetime(started_at, 'localtime'), 1, 10) AS date,
        platform,
        room_id AS roomId,
        room_name AS roomName,
        MAX(started_at) AS latestStarted,
        COUNT(*) AS recordings,
        COALESCE(SUM(state = 'completed'), 0) AS completed,
        COALESCE(SUM(state = 'failed'), 0) AS failed,
        COALESCE(SUM(COALESCE(file_size_bytes, 0)), 0) AS bytes,
        COALESCE(SUM(${DUR_MS_SQL}), 0) AS durationMs
       FROM recordings ${whereSql}
       GROUP BY date, platform, room_id`,
    )
    .all(...params) as Array<{
    date: string;
    platform: string;
    roomId: string;
    roomName: string;
    latestStarted: string;
    recordings: number;
    completed: number;
    failed: number;
    bytes: number;
    durationMs: number;
  }>;

  // ---- 组级折叠（内存 ∝ 组数，非行数）----
  let totalRecordings = 0;
  let totalCompleted = 0;
  let totalFailed = 0;
  let totalBytes = 0;
  let totalDurationMs = 0;
  const byDayMap = new Map<
    string,
    { recordings: number; durationMs: number; bytes: number }
  >();
  const byPlatformMap = new Map<
    string,
    { recordings: number; durationMs: number; bytes: number }
  >();
  const byRoomMap = new Map<
    string,
    {
      roomName: string;
      latestStarted: string;
      recordings: number;
      durationMs: number;
      bytes: number;
    }
  >();
  for (const c of cubeRows) {
    totalRecordings += c.recordings;
    totalCompleted += c.completed;
    totalFailed += c.failed;
    totalBytes += c.bytes;
    totalDurationMs += c.durationMs;

    const day = byDayMap.get(c.date) ?? {
      recordings: 0,
      durationMs: 0,
      bytes: 0,
    };
    day.recordings += c.recordings;
    day.durationMs += c.durationMs;
    day.bytes += c.bytes;
    byDayMap.set(c.date, day);

    const plat = byPlatformMap.get(c.platform) ?? {
      recordings: 0,
      durationMs: 0,
      bytes: 0,
    };
    plat.recordings += c.recordings;
    plat.durationMs += c.durationMs;
    plat.bytes += c.bytes;
    byPlatformMap.set(c.platform, plat);

    const room = byRoomMap.get(c.roomId);
    if (!room) {
      byRoomMap.set(c.roomId, {
        roomName: c.roomName,
        latestStarted: c.latestStarted,
        recordings: c.recordings,
        durationMs: c.durationMs,
        bytes: c.bytes,
      });
    } else {
      room.recordings += c.recordings;
      room.durationMs += c.durationMs;
      room.bytes += c.bytes;
      if (c.latestStarted > room.latestStarted) room.roomName = c.roomName; // 全局最新快照
    }
  }

  const successRate =
    totalCompleted + totalFailed > 0
      ? Math.round((totalCompleted / (totalCompleted + totalFailed)) * 100)
      : 100;

  const body = {
    from: opts.from,
    to: opts.to,
    totals: {
      recordings: totalRecordings,
      completed: totalCompleted,
      failed: totalFailed,
      durationMs: totalDurationMs,
      bytes: totalBytes,
      successRate,
    },
    byDay: [...byDayMap.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([date, v]) => ({
        date,
        recordings: v.recordings,
        durationMs: v.durationMs,
        bytes: v.bytes,
      })),
    // 平台名排序（bilibili<douyin，与旧版首现顺序在常规数据下一致；结构只加不改）。
    byPlatform: [...byPlatformMap.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([platform, v]) => ({
        platform,
        recordings: v.recordings,
        durationMs: v.durationMs,
        bytes: v.bytes,
      })),
    // 返全量分组（Q3 可展开全部零后端成本），TOP10+其他由前端切。
    byRoom: [...byRoomMap.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([roomId, v]) => ({
        roomId,
        roomName: v.roomName,
        recordings: v.recordings,
        durationMs: v.durationMs,
        bytes: v.bytes,
      })),
    generatedAt: services.clock.iso(),
  };
  return body;
}
