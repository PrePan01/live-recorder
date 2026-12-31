import { AppError } from '../../types/error.js';
import { isPlatform } from '../../types/room.js';
import type { ImportConfigInput } from './config.js';
import type { RecordingArchive } from './config-recordings.js';
import { LIVE_EVENT_SOURCES, type PredictionArchive } from '../../core/prediction-archive.js';

function check(valid: unknown, section: string): asserts valid {
  if (!valid) throw new AppError('CONFIG_INVALID', '备份中的' + section + '无效或冲突，未应用更改');
}
const object = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown) => typeof value === 'string' && !!value.trim();
const date = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const size = (value: number) => Number.isSafeInteger(value) && value >= 0;

function unique(ids: Set<string>, id: string | undefined, section: string) {
  if (id === undefined) return;
  check(text(id) && !ids.has(id), section);
  ids.add(id);
}

function validateHistory(archive: RecordingArchive) {
  check(Array.isArray(archive?.rooms), '录制历史');
  const ids = new Set<string>();
  for (const group of archive.rooms) {
    check(isPlatform(group?.platform) && text(group.url) && Array.isArray(group.recordings), '录制历史分组');
    for (const row of group.recordings) {
      check(text(row?.id) && date(row.startedAt) &&
        (row.endedAt === null || date(row.endedAt)) && (row.createdAt == null || date(row.createdAt)) &&
        (row.state === 'completed' || row.state === 'failed') &&
        (row.fileSizeBytes == null || size(row.fileSizeBytes)) && (row.retryCount == null || size(row.retryCount)), '录制记录');
      unique(ids, row.id, '录制 ID');
    }
  }
}

function validatePrediction(archive: PredictionArchive) {
  check(Array.isArray(archive?.rooms), '开播预测');
  const ids = new Set<string>();
  const levels = ['high', 'medium', 'low'];
  for (const group of archive.rooms) {
    check(isPlatform(group?.platform) && text(group.url), '预测房间');
    for (const key of ['events', 'forecasts', 'coverage', 'intervals', 'recordingSessions'] as const) {
      check(group[key] === undefined || Array.isArray(group[key]), '预测分组');
    }
    for (const row of group.events ?? []) {
      check(date(row?.detectedAt) && (row.source == null || LIVE_EVENT_SOURCES.includes(row.source as typeof LIVE_EVENT_SOURCES[number])) &&
        (row.lowerBoundAt == null || date(row.lowerBoundAt)) && (row.platformStartedAt == null || date(row.platformStartedAt)), '开播记录');
      unique(ids, row.id, '开播记录 ID');
    }
    for (const row of group.forecasts ?? []) {
      check(date(row?.targetDate) && date(row.generatedAt) && levels.includes(row.probability) &&
        (row.rawProbability == null || levels.includes(row.rawProbability)) &&
        (row.outcome == null || ['hit', 'miss', 'unknown'].includes(row.outcome)) &&
        [row.resolvedAt, row.windowStartAt, row.windowEndAt].every(v => v == null || date(v)), '预测记录');
    }
    for (const row of group.coverage ?? []) {
      check(date(row?.targetDate) && date(row.firstCheckedAt) && date(row.lastCheckedAt) &&
        Date.parse(row.firstCheckedAt) <= Date.parse(row.lastCheckedAt) && size(row.checks), '检测覆盖');
    }
    for (const row of group.intervals ?? []) {
      check(date(row?.startAt) && date(row.endAt) && Date.parse(row.startAt) <= Date.parse(row.endAt), '检测区间');
    }
    for (const row of group.recordingSessions ?? []) check(date(row?.startedAt), '录制起点');
  }
}

export function validateBackup(input: ImportConfigInput) {
  const { mode, settings, rooms, tags, alerts, storage, recordings, prediction } = input;
  check(input.version === undefined || input.version === 1, '版本');
  check(mode === undefined || mode === 'full' || mode === 'config', '模式');
  if (mode) {
    check(settings && rooms && tags, '配置');
    if (mode === 'full') check(alerts && recordings && prediction, '历史数据');
    else check(!alerts && !recordings && !prediction && !storage?.protectedIds, '仅配置模式');
  }
  for (const field of [settings, input.openlist, storage, input.appearance, input.preferences]) {
    check(field === undefined || object(field), '设置');
  }
  for (const field of [rooms, tags, alerts, input.xiaohongshuSources]) {
    check(field === undefined || Array.isArray(field), '列表');
  }
  if (settings) {
    check(settings.danmaku === undefined || typeof settings.danmaku?.enabled === 'boolean', '弹幕开关');
    check(settings.encodingMode === undefined || ['auto', 'software'].includes(settings.encodingMode), '编码设置');
    check(settings.checkIntervalSec === undefined || object(settings.checkIntervalSec), '检测设置');
    check(settings.namingRule === undefined || typeof settings.namingRule === 'string', '命名规则');
  }
  const roomIds = new Set<string>();
  const urls = new Set<string>();
  const scheduleIds = new Set<string>();
  const keywordIds = new Set<string>();
  const tagIds = new Set<string>();
  const alertIds = new Set<string>();
  function tag(value: unknown) {
    const item = value as { name?: string; color?: string };
    check(text(item?.name) && item.name!.trim().length <= 30 && (item.color === undefined || /^#[0-9a-f]{6}$/i.test(item.color)), '标签');
  }
  for (const item of tags ?? []) {
    tag(item);
    unique(tagIds, (item as { id?: string }).id, '标签 ID');
  }
  for (const room of rooms ?? []) {
    check(isPlatform(room?.platform) && text(room.url) && (room.tags === undefined || Array.isArray(room.tags)) &&
      (room.favorited === undefined || typeof room.favorited === 'boolean') &&
      (room.sortOrder === undefined || Number.isSafeInteger(room.sortOrder)), '房间');
    unique(roomIds, room.id, '房间 ID');
    unique(urls, room.platform + '|' + room.url, '房间地址');
    if (mode) for (const item of room.tags ?? []) tag(item);
    check((room.schedules === undefined || Array.isArray(room.schedules)) &&
      (room.keywordPlans === undefined || Array.isArray(room.keywordPlans)), '计划列表');
    for (const plan of room.schedules ?? []) unique(scheduleIds, plan?.id, '定时计划 ID');
    for (const plan of room.keywordPlans ?? []) unique(keywordIds, plan?.id, '关键词计划 ID');
  }
  for (const alert of alerts ?? []) {
    check(typeof alert?.message === 'string' && (alert.source === undefined || typeof alert.source === 'string') && (alert.occurredAt === undefined || date(alert.occurredAt)) &&
      (alert.level === undefined || ['info', 'warning', 'error'].includes(alert.level)) &&
      [alert.read, alert.resolved, alert.retryable].every(v => v == null || typeof v === 'boolean'), '告警');
    unique(alertIds, alert.id, '告警 ID');
  }
  if (storage) {
    check(size(storage.globalLimit) && object(storage.roomLimits) &&
      Object.values(storage.roomLimits).every(size), '存储上限');
    check(storage.protectedIds === undefined || (Array.isArray(storage.protectedIds) && storage.protectedIds.every(text)), '录像保护标记');
  }
  if (recordings !== undefined) validateHistory(recordings as RecordingArchive);
  if (prediction !== undefined) validatePrediction(prediction as PredictionArchive);
}
