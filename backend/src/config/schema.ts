import { normalizeNotifications, validateNotifications } from './notifications.js';
import { AppError } from '../types/error.js';
import { isWallRecordingQuality, type AppSettings } from '../types/settings.js';
import path from 'node:path';
import { CHECK_INTERVAL_MIN_SEC, CHECK_INTERVAL_MAX_SEC } from './check-guard.js';
import { validatePipelineConfig } from './pipeline.js';

/** 配置校验（阶段 B 手写检查；阶段 B-E4 路由层补 JSON Schema）。 */
export function validateSettings(input: unknown): AppSettings {
  if (typeof input !== 'object' || input === null) {
    throw new AppError('CONFIG_LOAD_FAILED', '配置格式非法');
  }
  const s = input as Partial<AppSettings>;
  if (typeof s.recordingDirectory !== 'string' || s.recordingDirectory.length === 0) {
    throw new AppError('DIRECTORY_NOT_WRITABLE', '录像目录未配置');
  }
  // QA #7 观察项（纵深防御）：recordingDirectory 必须为绝对路径——防止绕过前端直接 API 保存相对/非法路径，仅靠录制时兜底。
  if (!path.isAbsolute(s.recordingDirectory)) {
    throw new AppError('DIRECTORY_NOT_WRITABLE', '录像目录必须为绝对路径');
  }
  if ([s.recordingPlatformSubfolder, s.recordingRoomSubfolder].some(value => value !== undefined && typeof value !== 'boolean')) {
    throw new AppError('CONFIG_INVALID', '平台和直播间文件夹开关必须为布尔值');
  }
  if (!Number.isInteger(s.maxConcurrentRecordings) || typeof s.maxConcurrentRecordings !== 'number' || s.maxConcurrentRecordings < 1 || s.maxConcurrentRecordings > 8) {
    throw new AppError('CONFIG_INVALID', '最大并发数需为 1-8 之间的整数');
  }
  if (s.recordingFormat !== undefined && s.recordingFormat !== 'source_flv' && s.recordingFormat !== 'mp4_after') {
    throw new AppError('CONFIG_INVALID', '录制格式仅支持 source_flv / mp4_after');
  }
  if (s.quality !== undefined && s.quality !== 'original' && s.quality !== '1080p' && s.quality !== '720p' && s.quality !== '540p' && s.quality !== '360p') {
    throw new AppError('CONFIG_INVALID', 'quality 仅支持 original / 1080p / 720p / 540p / 360p');
  }
  if (s.wallRecordingQuality !== undefined && !isWallRecordingQuality(s.wallRecordingQuality)) {
    throw new AppError('CONFIG_INVALID', '直播墙录制清晰度仅支持 720p、1080p、1440p 和 4K');
  }
  if (s.autoRecord !== undefined && typeof s.autoRecord !== 'boolean') {
    throw new AppError('CONFIG_INVALID', 'autoRecord 必须为布尔值');
  }
  if (s.delayedStopEnabled !== undefined && typeof s.delayedStopEnabled !== 'boolean') {
    throw new AppError('CONFIG_INVALID', 'delayedStopEnabled 必须为布尔值');
  }
  if (s.confirmAfterComplete !== undefined && typeof s.confirmAfterComplete !== 'boolean') {
    throw new AppError('CONFIG_INVALID', 'confirmAfterComplete 必须为布尔值');
  }
  if (s.preventSleepWhileRecording !== undefined && typeof s.preventSleepWhileRecording !== 'boolean') {
    throw new AppError('CONFIG_INVALID', '录制中防止系统休眠必须为布尔值');
  }
  if (s.highlightBufferSeconds !== undefined && (!Number.isInteger(s.highlightBufferSeconds) || s.highlightBufferSeconds < 5 || s.highlightBufferSeconds > 600)) {
    throw new AppError('CONFIG_INVALID', '精彩时刻缓存时长需为 5 秒至 10 分钟');
  }
  if (s.highlightEnabled !== undefined && typeof s.highlightEnabled !== 'boolean') {
    throw new AppError('CONFIG_INVALID', 'highlightEnabled 必须为布尔值');
  }
  if (s.theme !== undefined && s.theme !== 'light' && s.theme !== 'dark' && s.theme !== 'system') {
    throw new AppError('CONFIG_INVALID', 'theme 仅支持 light/dark/system');
  }
  if (s.floatingRecorderSize !== undefined && (!Number.isInteger(s.floatingRecorderSize) || s.floatingRecorderSize < 20 || s.floatingRecorderSize > 100)) {
    throw new AppError('CONFIG_INVALID', '全局录制按钮大小需在 20-100px 之间');
  }
  const ci = s.checkIntervalSec;
  const validInterval = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= CHECK_INTERVAL_MIN_SEC && value <= CHECK_INTERVAL_MAX_SEC;
  if (!ci || ![ci.default, ci.bilibili, ci.douyin].every(validInterval) ||
      [ci.youtube, ci.xiaohongshu, ci.douyu, ci.huya].some(value => value !== undefined && !validInterval(value))) {
    throw new AppError('CONFIG_INVALID', `检测间隔需为 ${CHECK_INTERVAL_MIN_SEC}~${CHECK_INTERVAL_MAX_SEC} 秒的整数`);
  }
  const r = s.retry;
  if (!r || !Array.isArray(r.delaysSeconds) || r.delaysSeconds.length === 0 || typeof r.maxAttempts !== 'number' || r.maxAttempts < 0) {
    throw new AppError('CONFIG_INVALID', '重连配置非法');
  }
  const d = s.diskGuard;
  if (!d || typeof d.minFreeBytes !== 'number' || d.minFreeBytes < 0 || typeof d.minFreePercent !== 'number' || d.minFreePercent < 0 || d.minFreePercent > 90) {
    throw new AppError('CONFIG_INVALID', '磁盘保护配置非法');
  }
  const m = s.mail;
  if (m && (typeof m.host !== 'string' || typeof m.port !== 'number' || !Array.isArray(m.recipients))) {
    throw new AppError('CONFIG_INVALID', '邮件配置非法');
  }
  if (s.qmsg !== undefined) {
    if (!s.qmsg || typeof s.qmsg !== 'object' || Array.isArray(s.qmsg) || typeof s.qmsg.enabled !== 'boolean') {
      throw new AppError('CONFIG_INVALID', 'QQ 通知开关必须为布尔值');
    }
    // Only ordinary configuration belongs in the settings repository (including imports).
    s.qmsg = { enabled: s.qmsg.enabled };
  }
  if (s.notifications !== undefined) {
    s.notifications = normalizeNotifications(s.notifications);
    const error = validateNotifications(s.notifications);
    if (error) throw error;
  }
  if (s.pipeline !== undefined) {
    const error = validatePipelineConfig(s.pipeline);
    if (error) throw error;
  }
  return s as AppSettings;
}
