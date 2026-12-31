import type { Platform } from "./room.js";
import type { Quality } from './recording.js';
import type { OpenListConfig } from './upload.js';
import type { DanmakuExportFormat } from '../danmaku/export.js';

export const WALL_RECORDING_RESOLUTIONS = {
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080 },
  '1440p': { width: 2560, height: 1440 },
  '4k': { width: 3840, height: 2160 },
} as const;
export type WallRecordingQuality = keyof typeof WALL_RECORDING_RESOLUTIONS;
export const DEFAULT_WALL_RECORDING_QUALITY: WallRecordingQuality = '1080p';

export function isWallRecordingQuality(value: unknown): value is WallRecordingQuality {
  return typeof value === 'string' && Object.hasOwn(WALL_RECORDING_RESOLUTIONS, value);
}

export function resolveWallRecordingQuality(value: unknown): WallRecordingQuality {
  return isWallRecordingQuality(value) ? value : DEFAULT_WALL_RECORDING_QUALITY;
}

export interface RetryConfig {
  maxAttempts: number;
  delaysSeconds: number[];
}

export interface DiskGuardConfig {
  minFreeBytes: number;
  minFreePercent: number;
}

export interface CheckIntervalSec {
  default: number;
  bilibili: number;
  douyin: number;
  xiaohongshu?: number;
  youtube?: number;
  douyu?: number;
  huya?: number;
}

export interface MailConfig {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  from: string;
  recipients: string[];
}

/** 输出视图：不回显密码，仅 passwordSet 派生标记（SecretStore 中是否存在键）。 */
export interface MailConfigView extends MailConfig {
  passwordSet: boolean;
}

/** 录制文件格式：source_flv=源 FLV 直写（.flv，无损最快）；mp4_after=完成后 ffmpeg 转封装 MP4。 */
export type RecordingFormat = 'source_flv' | 'mp4_after';

/** 界面主题（V5）：light=浅色、dark=深色、system=跟随系统；随 settings 读写。 */
export type ThemePreference = 'light' | 'dark' | 'system';

export interface AppSettings {
  recordingDirectory: string;
  recordingPlatformSubfolder?: boolean;
  recordingRoomSubfolder?: boolean;
  maxConcurrentRecordings: number;
  /** 录制默认清晰度（阶段 C 生效）；recordings.quality 内部列记录实际使用值。 */
  quality: Quality;
  wallRecordingQuality?: WallRecordingQuality;
  /** 录制格式（v4）：source_flv 直写或完成后转 MP4。 */
  recordingFormat: RecordingFormat;
  /** 检测到开播时是否自动录制：默认 false；false=仅检测不自动录。 */
  autoRecord: boolean;
  checkIntervalSec: CheckIntervalSec;
  retry: RetryConfig;
  diskGuard: DiskGuardConfig;
  mail: MailConfig;
  /** 邮件去重窗口 v1 固定 30 分钟，不暴露到 /settings。 */
  dedupeWindowMinutes: number;
  /** V5 界面主题偏好；缺省 system。 */
  theme: ThemePreference;
  /** 全局悬浮录制按钮半径（px）。 */
  floatingRecorderSize: number;
  /** V5 通知偏好（开播/录制/磁盘事件预设+开关）。 */
  notifications?: NotificationPreference;
  qmsg?: { enabled: boolean };
  /** V5 后处理管线配置（Batch2 主干基建；P0 阶段先立契约与默认值）。 */
  pipeline?: PipelineConfig;
  /** V5 录制文件命名模板；修改只影响新录制。 */
  namingRule?: string;
  delayedStopEnabled?: boolean;
  /** 录制完成后是否询问保留：默认关；开启后完成进入待确认态并挂起管线/上传，保留则恢复、不保留则删除。 */
  confirmAfterComplete?: boolean;
  preventSleepWhileRecording?: boolean;
  /** 普通观看的精彩时刻缓存上限（秒），默认 5 分钟。 */
  highlightBufferSeconds?: number;
  /** 精彩时刻总开关；关闭时普通观看不写入回溯缓存。 */
  highlightEnabled?: boolean;
  /** V5 OpenList 上传配置。 */
  openlist?: OpenListConfig;
  /** 编码方式：auto=硬编优先失败回退软编（默认）；software=只软编。作用于后处理压缩与片段重编码。 */
  encodingMode?: 'auto' | 'software';
  /** 录制弹幕总开关（默认关），开启后可按房间关闭。 */
  danmaku?: { enabled: boolean };
}

export const DEFAULT_NAMING_RULE = '{room}_{date}_{time}';

/** 命名模板支持的变量。 */
export const NAMING_VARS = ['room', 'platform', 'date', 'time', 'quality', 'roomId', 'roomTitle'] as const;
export const ROOM_TITLE_VARIABLE = '{roomTitle}';

export interface NotificationEventPreference {
  /** 开播提醒：直播检测到开播时通知。 */
  liveStarted: boolean;
  /** 录制开始提醒。 */
  recordingStarted: boolean;
  /** 录制结束提醒。 */
  recordingEnded: boolean;
  /** 录制失败提醒。 */
  recordingFailed: boolean;
  /** 磁盘空间不足提醒。 */
  diskSpaceLow: boolean;
  /** 上传失败提醒（OpenList 等）。 */
  uploadFailed: boolean;
  pipelineCompleted: boolean;
  pipelineFailed: boolean;
}

/** 通知偏好按投递渠道保存；邮件还需 mail.enabled 和有效 SMTP 配置。 */
export interface NotificationPreference {
  desktop: NotificationEventPreference;
  email: NotificationEventPreference;
  qq: NotificationEventPreference;
  dedupeWindowMinutes: number;
}

export const DEFAULT_NOTIFICATION_PREFERENCE: NotificationPreference = {
  desktop: { liveStarted: true, recordingStarted: true, recordingEnded: false, recordingFailed: true, diskSpaceLow: true, uploadFailed: true, pipelineCompleted: false, pipelineFailed: false },
  // 保持历史邮件实际覆盖范围；新增事件默认不额外发送邮件。
  email: { liveStarted: true, recordingStarted: false, recordingEnded: false, recordingFailed: true, diskSpaceLow: true, uploadFailed: false, pipelineCompleted: false, pipelineFailed: false },
  qq: { liveStarted: true, recordingStarted: true, recordingEnded: true, recordingFailed: true, diskSpaceLow: true, uploadFailed: true, pipelineCompleted: true, pipelineFailed: true },
  dedupeWindowMinutes: 30,
};

/** V5 后处理管线配置（写入 settings 扩展，管线仅消费显式启用的开关）。 */
export interface PipelineConfig {
  /** 总开关：false 时录制完成不进管线（等价 not_required）。 */
  enabled: boolean;
  /** ffprobe 完整性校验。 */
  verify: boolean;
  /** 配置化切片（秒）；0/缺省=不切片。 */
  segmentSeconds: number;
  /** 可选压缩（-crf）；null/缺省=不压缩。 */
  crf: number | null;
  /** 归档目录；空=不归档。 */
  archiveDirectory: string;
  /** 管线并发上限（V5 定 N=2，录制主链路优先）。 */
  maxConcurrency: number;
  /** 导出音频（mp3，CBR 192k）；默认关，只对之后触发的 run 生效（评估稿 c0e54a5f）。 */
  exportAudio: boolean;
  exportDanmaku?: boolean;
  danmakuFormats?: DanmakuExportFormat[];
  /** 封面导出。 */
  exportCover: boolean;
  /** 输出格式：source=保留录制源格式；mp4=在独立格式转换步骤无损转为 MP4。 */
  outputFormat: 'source' | 'mp4';
  /** 转为 MP4 成功后是否删除录制源文件；仅 outputFormat=mp4 时生效。 */
  deleteSourceAfterConvert: boolean;
}

export const DEFAULT_PIPELINE_CONFIG: PipelineConfig = {
  enabled: false,
  verify: true,
  segmentSeconds: 0,
  crf: null,
  archiveDirectory: '',
  maxConcurrency: 2,
  exportAudio: false,
  exportDanmaku: false,
  danmakuFormats: [],
  exportCover: true,
  outputFormat: 'source',
  deleteSourceAfterConvert: false,
};

export interface SettingsView {
  autoUpload: boolean;
  recordingDirectory: string;
  recordingPlatformSubfolder: boolean;
  recordingRoomSubfolder: boolean;
  maxConcurrentRecordings: number;
  quality: Quality;
  wallRecordingQuality: WallRecordingQuality;
  recordingFormat: RecordingFormat;
  autoRecord: boolean;
  checkIntervalSec: CheckIntervalSec;
  /** 各平台生效检测间隔默认（含平台默认兜底，单出口解析）：批量弹窗「跟随全局」标签用。 */
  checkIntervalDefaults: Record<Platform, number>;
  /** 检测负载供数（与调度器同一纯函数出数）：设置页提示行用，不含任何凭据。 */
  detectionLoad: {
    perMinute: number;
    limitPerMinute: number;
    staggered: boolean;
    queued: number;
  };
  retry: RetryConfig;
  diskGuard: DiskGuardConfig;
  mail: MailConfigView;
  qmsg: { enabled: boolean; keySet: boolean };
  /** v1.3：抖音 Cookie 是否已配置（值存 SecretStore，不落盘、不回显）。 */
  douyinCookie: { hasCookie: boolean };
  /** B站 Cookie 是否已配置（值存 SecretStore，不落盘、不回显）；用于获取蓝光/原画档位。 */
  bilibiliCookie: { hasCookie: boolean };
  xiaohongshuCookie?: { hasCookie: boolean };
  youtubeCookie?: { hasCookie: boolean };
  douyuCookie?: { hasCookie: boolean };
  huyaCookie?: { hasCookie: boolean };
  /** V5 界面主题偏好。 */
  theme: ThemePreference;
  floatingRecorderSize: number;
  /** V5 通知偏好视图（与写入契约一致）。 */
  notifications?: NotificationPreference;
  /** V5 后处理管线配置视图（与写入契约一致）。 */
  pipeline?: PipelineConfig;
  /** V5 录制文件命名模板。 */
  namingRule: string;
  delayedStopEnabled: boolean;
  /** 录制完成后是否询问保留。 */
  confirmAfterComplete: boolean;
  preventSleepWhileRecording: boolean;
  highlightBufferSeconds: number;
  highlightEnabled: boolean;
  /** 编码方式：auto=硬编优先失败回退（默认）；software=只软编。 */
  encodingMode: 'auto' | 'software';
  /** 弹幕采集开关（回传面），房间覆盖在 room.danmakuEnabled。 */
  danmaku: { enabled: boolean };
}
