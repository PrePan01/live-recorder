import type { ErrorObject } from '../types/error.js';
import type { Platform } from '../types/room.js';
import type { UploadJobStatus } from './upload.js';

export type Quality = 'original' | '1080p' | '720p' | '540p' | '360p';

export type RecordingState =
  | 'pending'
  | 'recording'
  | 'reconnecting'
  | 'processing'
  | 'awaiting_confirmation'
  | 'completed'
  | 'failed';

/** 发起录制的入口；悬浮窗录制完成后始终保留文件。 */
export type RecordingOrigin = 'manual' | 'automatic' | 'floating' | 'highlight' | 'clip';

/**
 * 录制结束原因：区分正常收尾与各类中断。
 * natural=直播结束/下播自然收尾；stopped=手动停止；
 * interrupted=网络中断导致重连耗尽（去重时不算"已录过"，网络恢复后仍可续录）；
 * service_restart=服务重启中断（只标注，不自动续录）。
 */
export type RecordingEndReason = 'natural' | 'stopped' | 'interrupted' | 'service_restart' | 'clip_export';

/** 录制文件完整性：verified=ffprobe 校验通过、failed=损坏/截断、pending=校验中或 ffprobe 缺失。 */
export type RecordingIntegrity = 'verified' | 'failed' | 'pending';

/** 后处理管线状态（V5）：not_required=未启用管线、queued=排队中、running=处理中、ok=成功、partial=部分成功、failed=失败。 */
export type PipelineStatus = 'not_required' | 'queued' | 'running' | 'ok' | 'partial' | 'failed';

/** 后处理 sidecar 元数据（V5）：录制完成后由管线写入，供历史页展示真实时长/断流次数/清晰度/大小。 */
export interface RecordingMetadata {
  /** AAC 配置在重连后变化，转 MP4 时须统一音频采样参数。 */
  flvAudioChanged?: boolean;
  source?: { width: number; height: number; videoCodec: string; audioCodec: string };
  durationMs: number | null;
  segmentCount: number;
  quality: string | null;
  size: number;
  /** 实际编码方式（导出/转码任务显示面），未编码任务=null。 */
  actualEncoder?: string | null;
  /** 回退原因人话（未回退=null）。 */
  fallbackReason?: string | null;
}

export interface Recording {
  id: string;
  roomId: string;
  roomName: string;
  platform: Platform;
  streamSessionId: string | null;
  streamTitle: string;
  state: RecordingState;
  startedAt: string;
  endedAt: string | null;
  filePath: string | null;
  fileSizeBytes: number;
  failureReason: ErrorObject | null;
  retryCount: number;
  systemSleepInterrupted?: boolean;
  createdAt: string;
  origin?: RecordingOrigin;
  quality?: Quality;
  /** 录制发起时设置的期望画质（settings.quality 快照），用于历史页判断是否发生画质回退——不依赖当前设置（PrePan：当前设置不应影响已录制记录）。 */
  expectedQuality?: Quality;
  integrity?: RecordingIntegrity;
  /** 校验细分态：pending=尚未校验、queued/verifying=队列中、ok/failed/unverifiable 与 integrity 对应（失败细分环境/损坏）。 */
  integrityState?: 'pending' | 'queued' | 'verifying' | 'ok' | 'failed' | 'unverifiable';
  integrityAttempts?: number;
  integrityLastAttempt?: string;
  integrityError?: string | null;
  verifyQueuePosition?: number | null;
  /** 本场中断次数（与缺失时长同口径：主表聚合「N 次中断·共 X 秒」；空=旧数据只显秒数）。 */
  gapCount?: number;
  gapSummary?: { gapCount: number; totalMissingMs: number; estimated: boolean };
  /** V5 后处理管线状态（未参与管线时缺省）。 */
  pipelineStatus?: PipelineStatus;
  /** V5 后处理 sidecar 元数据（真实时长/片段数/清晰度/大小）。 */
  metadata?: RecordingMetadata;
  /** V5 封面帧路径（可选，媒体封面占位 404）。 */
  coverPath?: string;
  /** V5 最近上传任务快照（历史页上传状态列，无任务时缺省）。 */
  upload?: { transfer?: import('./upload.js').UploadTransfer; status: UploadJobStatus; progress: number; remotePath: string | null; error: string | null };
  /** 结束原因（录制收尾时写入；进行中的录制缺省）。 */
  endReason?: RecordingEndReason;
  /** 录制中途累计缺失时长（毫秒）：中断恢复后未录到的时间总和，历史页标注"中途缺失 N 秒"。 */
  missingMs?: number;
  /** 精彩时刻缓存正在导出。仅用于让确认弹窗可提前出现时安全恢复状态。 */
  highlightExportPending?: boolean;
  /** 导出尚未结束时用户已提交的保留决定；null 代表尚未决定。 */
  highlightConfirmationDecision?: boolean | null;
  highlightConfirmationFileName?: string | null;
  /** 片段导出进度（0-100）：导出进行中为数字、终态为 null；历史行据此显示「导出中 x%」。 */
  progressPercent?: number | null;
  /** 跳播定位索引状态（仅录制中的 FLV 行携带）：ready=可跳播、building=补建中、missing=无索引。 */
  seekIndexState?: 'ready' | 'building' | 'missing';
  /** 索引补建进度（0-100），仅 building 时携带。 */
  seekIndexProgress?: number;
  /** 自动存储清理把本地视频移入系统回收站后的结果（历史记录与资料保留）。 */
  trash?: RecordingTrashInfo;
}

export interface RecordingTrashInfo {
  status: 'complete' | 'partial';
  trashedAt: string;
  movedFiles: string[];
}
