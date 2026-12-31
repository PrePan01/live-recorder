import type { Platform } from "./room";

export type Quality = "original" | "1080p" | "720p" | "540p" | "360p";
export type WallRecordingQuality = "720p" | "1080p" | "1440p" | "4k";

export type RecordingFormat = "source_flv" | "mp4_after";

export type ThemePreference = "light" | "dark" | "system";

import type { NotificationPreference } from "./notification";
import type { PipelineConfig } from "./pipeline";

export type PlatformIntervals = {
  default: number;
  bilibili: number;
  douyin: number;
  xiaohongshu?: number;
  youtube?: number;
  douyu?: number;
  huya?: number;
};

export interface RetryPolicy {
  maxAttempts: number;
  delaysSeconds: number[];
}

export interface DiskGuard {
  minFreeBytes: number;
  minFreePercent: number;
}

export interface MailSettings {
  enabled: boolean;
  host: string | null;
  port: number | null;
  secure: boolean;
  username: string | null;
  from: string | null;
  recipients: string[];
  /** true 表示 SecretStore 已存密码；响应永不回显明文 */
  passwordSet: boolean;
}

export interface Settings {
  autoUpload?: boolean;
  recordingDirectory: string;
  recordingPlatformSubfolder?: boolean;
  recordingRoomSubfolder?: boolean;
  maxConcurrentRecordings: number;
  checkIntervalSec: PlatformIntervals;
  checkIntervalDefaults?: Record<Platform, number>;
  detectionLoad?: {
    perMinute: number;
    limitPerMinute: number;
    staggered: boolean;
    queued: number;
  };
  quality: Quality;
  wallRecordingQuality?: WallRecordingQuality;
  recordingFormat: RecordingFormat;
  autoRecord: boolean;
  danmaku: { enabled: boolean };
  encodingMode?: "auto" | "software";
  retry: RetryPolicy;
  diskGuard: DiskGuard;
  mail: MailSettings;
  qmsg?: { enabled: boolean; keySet: boolean };
  douyinCookie: { hasCookie: boolean };
  bilibiliCookie: { hasCookie: boolean };
  xiaohongshuCookie?: { hasCookie: boolean };
  youtubeCookie?: { hasCookie: boolean };
  douyuCookie?: { hasCookie: boolean };
  huyaCookie?: { hasCookie: boolean };
  theme?: ThemePreference;
  floatingRecorderSize?: number;
  notifications?: NotificationPreference;
  delayedStopEnabled?: boolean;
  confirmAfterComplete?: boolean;
  preventSleepWhileRecording?: boolean;
  highlightBufferSeconds?: number;
  highlightEnabled?: boolean;
  pipeline?: PipelineConfig;
  namingRule?: string;
}

export interface SettingsDefaults {
  settings: Pick<
    Settings,
    | "recordingPlatformSubfolder"
    | "recordingRoomSubfolder"
    | "maxConcurrentRecordings"
    | "checkIntervalSec"
    | "quality"
    | "wallRecordingQuality"
    | "autoRecord"
    | "danmaku"
    | "theme"
    | "floatingRecorderSize"
    | "delayedStopEnabled"
    | "confirmAfterComplete"
    | "preventSleepWhileRecording"
    | "highlightBufferSeconds"
    | "highlightEnabled"
    | "encodingMode"
  >;
  pipeline: Omit<PipelineConfig, "archiveDirectory" | "maxConcurrency">;
  notifications: NotificationPreference;
  naming: { namingRule: string };
  openlist: { enabled: boolean; deleteSourceAfterUpload: boolean };
  email: { enabled: boolean };
  qmsg: { enabled: boolean };
}

export interface MailInput {
  enabled?: boolean;
  host?: string;
  port?: number;
  secure?: boolean;
  username?: string;
  from?: string;
  recipients?: string[];
  password?: string;
}

export interface SettingsInput {
  recordingDirectory?: string;
  recordingPlatformSubfolder?: boolean;
  recordingRoomSubfolder?: boolean;
  maxConcurrentRecordings?: number;
  checkIntervalSec?: Partial<PlatformIntervals>;
  quality?: Quality;
  wallRecordingQuality?: WallRecordingQuality;
  recordingFormat?: RecordingFormat;
  autoRecord?: boolean;
  danmaku?: { enabled?: boolean };
  encodingMode?: "auto" | "software";
  mail?: MailInput;
  douyinCookie?: string;
  bilibiliCookie?: string;
  xiaohongshuCookie?: string;
  youtubeCookie?: "";
  douyuCookie?: string;
  huyaCookie?: string;
  theme?: ThemePreference;
  floatingRecorderSize?: number;
  delayedStopEnabled?: boolean;
  confirmAfterComplete?: boolean;
  preventSleepWhileRecording?: boolean;
  highlightBufferSeconds?: number;
  highlightEnabled?: boolean;
}
