import type { Platform } from "./room";
import type { ApiErrorEnvelope } from "./error";

export type RecordingState =
  | "pending"
  | "recording"
  | "reconnecting"
  | "awaiting_confirmation"
  | "processing"
  | "completed"
  | "failed";

export type RecordingIntegrity = "verified" | "failed" | "pending";

export type RecordingIntegrityState =
  "pending" | "queued" | "verifying" | "ok" | "failed" | "unverifiable";

/**
 * 录制结束原因：natural=直播结束自然收尾、stopped=手动停止、
 * interrupted=中断（网络/写盘）停止、service_restart=服务重启中断。
 */
export type RecordingEndReason =
  "natural" | "stopped" | "interrupted" | "service_restart" | "clip_export";

export type PipelineStatus =
  "not_required" | "queued" | "running" | "ok" | "partial" | "failed";

export type UploadSnapshotStatus =
  "queued" | "running" | "ok" | "failed" | "cancelled" | "unconfirmed";

export interface UploadSnapshot {
  transfer?: import("../api/openlist").UploadTransfer;
  status: UploadSnapshotStatus;
  progress: number;
  remotePath: string | null;
  error: string | null;
  updatedAt?: string | null;
}

export interface PipelineMetadata {
  source?: {
    width: number;
    height: number;
    videoCodec: string;
    audioCodec: string;
  };
  durationMs: number;
  segmentCount: number;
  quality: string;
  size: number;
}

export interface RecordingGap {
  id: string;
  startedAt: string;
  endedAt: string;
  missingMs: number;
  kind: string;
  evidence: string | null;
  positionMs?: number;
  estimated?: boolean;
}

export interface RecordingMarker {
  id: string;
  recordingId: string;
  positionSeconds: number;
  endPositionSeconds?: number | null;
  text: string;
  createdAt: string;
  updatedAt: string;
}

export type Availability = "available" | "offline" | "deleted" | "unknown";

export type RecordingAvailability = Availability | "checking";

export interface Recording {
  availability?: RecordingAvailability;
  recordOnly?: boolean;
  id: string;
  origin?: "manual" | "automatic" | "floating" | "highlight" | "clip";
  roomId: string;
  roomName: string;
  platform: Platform;
  streamSessionId: string | null;
  streamTitle: string;
  quality: string | null;
  expectedQuality: string | null;
  integrity: RecordingIntegrity | null;
  integrityState?: RecordingIntegrityState;
  integrityAttempts?: number;
  integrityLastAttempt?: string;
  integrityError?: string | null;
  verifyQueuePosition?: number | null;
  gapCount?: number;
  state: RecordingState;
  pipelineStatus: PipelineStatus | null;
  upload: UploadSnapshot | null;
  metadata: PipelineMetadata | null;
  coverPath: string | null;
  startedAt: string;
  endedAt: string | null;
  filePath: string | null;
  fileSizeBytes: number;
  failureReason: ApiErrorEnvelope | null;
  retryCount: number;
  systemSleepInterrupted?: boolean;
  /** 片段导出进行中的进度百分比（0-100）；无后台导出或终态时为空。 */
  progressPercent?: number | null;
  hasDanmaku?: boolean;
  danmakuCount?: number;
  /** 缺失账摘要（列表直渲）：次数/总缺失毫秒/旧记录估算位。 */
  gapSummary?: {
    gapCount: number;
    totalMissingMs: number;
    estimated?: boolean;
  };
  seekIndexState?: "ready" | "building" | "missing";
  /** 索引建立进度（0-100，可选展示用）。 */
  seekIndexProgress?: number;
  /** 结束原因（进行中的录制缺省）。 */
  endReason?: RecordingEndReason | null;
  /** 录制中途累计缺失时长（毫秒）：中断恢复后未录到的时间总和。 */
  missingMs?: number | null;
  highlightExportPending?: boolean;
  highlightConfirmationDecision?: boolean | null;
  highlightConfirmationFileName?: string | null;
  /** 自动存储清理把本地视频移入系统回收站后的结果（资料仍保留）。 */
  trash?: {
    status: "complete" | "partial";
    trashedAt: string;
    movedFiles: string[];
  } | null;
}

export interface RecordingFilters {
  title?: string;
  roomId?: string;
  sessionId?: string;
  state?: RecordingState;
  dateFrom?: string;
  dateTo?: string;
}

export interface RecordingQuery extends RecordingFilters {
  page?: number;
  pageSize?: number;
  groupBy?: string;
  recordingId?: string;
}

export type RecordingGroupBy = "room" | "session";

export interface RecordingGroup {
  platform?: Platform;
  roomId: string;
  roomName: string;
  sessionId: string | null;
  recordingId: string | null;
  streamTitle: string;
  startedAt: string;
  count: number;
}

export interface RecordingPage<T = Recording> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export type PagedRecordings = RecordingPage;
