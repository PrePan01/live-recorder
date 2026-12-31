import type { CheckIntervalSec, DiskGuardConfig, RetryConfig } from '../types/settings.js';
import { DEFAULT_PIPELINE_CONFIG, DEFAULT_NOTIFICATION_PREFERENCE, DEFAULT_WALL_RECORDING_QUALITY } from '../types/settings.js';

export const SERVICE_PORT = 43120;
export const SERVICE_HOST = '127.0.0.1';
export const API_BASE_PATH = '/api/v1';

export const DEFAULT_CHECK_INTERVAL: CheckIntervalSec = {
  default: 60,
  bilibili: 60,
  douyin: 120,
  xiaohongshu: 120,
  youtube: 120,
  douyu: 60,
  huya: 60,
};

export const DEFAULT_RETRY: RetryConfig = {
  maxAttempts: 3,
  delaysSeconds: [5, 15, 45],
};

export const DEFAULT_DISK_GUARD: DiskGuardConfig = {
  minFreeBytes: 21_474_836_480, // 20 GiB
  minFreePercent: 10,
};

export const DEFAULT_SETTINGS = {
  recordingDirectory: '',
  recordingPlatformSubfolder: true,
  recordingRoomSubfolder: true,
  maxConcurrentRecordings: 2,
  quality: 'original' as const,
  wallRecordingQuality: DEFAULT_WALL_RECORDING_QUALITY,
  recordingFormat: 'source_flv' as const,
  // 首次使用默认仅检测，不在用户明确授权前自动写入录制文件。
  autoRecord: false as const,
  checkIntervalSec: DEFAULT_CHECK_INTERVAL,
  retry: DEFAULT_RETRY,
  diskGuard: DEFAULT_DISK_GUARD,
  mail: {
    enabled: false,
    host: '',
    port: 465,
    secure: true,
    username: '',
    from: '',
    recipients: [] as string[],
  },
  dedupeWindowMinutes: 30,
  theme: 'system' as const,
  floatingRecorderSize: 36,
  notifications: DEFAULT_NOTIFICATION_PREFERENCE,
  qmsg: { enabled: false },
  pipeline: DEFAULT_PIPELINE_CONFIG,
  namingRule: '{room}_{date}_{time}',
  delayedStopEnabled: false,
  confirmAfterComplete: false,
  preventSleepWhileRecording: true,
  highlightBufferSeconds: 300,
  highlightEnabled: true,
};
