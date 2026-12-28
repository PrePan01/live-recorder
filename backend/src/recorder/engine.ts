import type { ErrorObject } from "../types/index.js";
import type { StreamUrlResult } from "../platform/adapter.js";
import type { FlvJoinState } from "./flv-handoff.js";

export type StreamInput = Pick<StreamUrlResult, "url" | "format" | "youtube" | "headers" | "streamSessionId" | "alternateUrls" | "recoveryPlaylists" | "recoveryPlaylistMode">;

/**
 * 续录选项：中断恢复后接着写同一个文件，而不是另开一个文件。
 * 同一场直播的多次中断恢复因此在磁盘上只留一个文件、历史里只留一条记录。
 */
export interface HlsCursor { sequence: number; discontinuitySequence: number }

export interface RecordingResumeOptions {
  /** 追加到已存在的文件（保留已录内容），而不是截断重建。 */
  append: boolean;
  /** 分段写入时，前面各段的累计大小。 */
  previousBytes?: number;
  /** 本段媒体时间戳统一加上的偏移（上一段结尾时间戳），保证拼接处播放连续。 */
  timestampOffsetMs: number;
  hlsCursor?: HlsCursor;
  recordingId?: string;
  flvJoin?: {
    state: FlvJoinState;
    sameBroadcast: boolean;
    sameUrlWithoutId?: string;
    /** All candidates in this invocation have already been issued for this broadcast. */
    fast?: boolean;
    bilibili?: boolean;
    elapsedMs?(): number;
    /** Retry the prior CDN alongside its alternate only after a dropped socket. */
    retryUrl?: string;
    attempt(event: FlvSourceAttempt): void;
  };
}

export interface FlvSourceAttempt {
  url: string;
  remaining: readonly string[];
  stage: "connecting" | "connected" | "failed";
  elapsedMs: number;
  httpStatus?: number;
  error?: ErrorObject;
  willTryNext?: boolean;
}

export type TimelineGap =
  | { kind: "flv_timestamp_jump"; mediaPositionMs: number; track: "video" | "audio"; jumpMs: number }
  | { kind: "hls_sequence_gap"; expectedSequence: number; firstSequence: number };

export interface MediaRecovery {
  timeline?: TimelineGap;
  method: "overlap" | "hls" | "source_clock" | "audio_clock" | "unverified";
  missingMs: number | null;
  restoredFrames?: number;
  early?: boolean;
}

export type RecordingEvent =
  | { type: "media_recovery"; recovery: MediaRecovery }
  | { type: "flv_audio_changed" }
  | { type: "media_info"; source: { width: number; height: number; videoCodec: string; audioCodec: string } }
  | { type: "file_created"; filePath: string; readFileSize?: () => number }
  | { type: "data"; chunk: Buffer; timeline?: TimelineGap; previewForwarded?: boolean; mediaTimestampMs?: number; receivedAt?: number }
  | { type: "preview_data"; chunk: Buffer; recordingOffsetMs?: number | null }
  | { type: "completed"; fileSize: number; endTimestampMs?: number; hlsCursor?: HlsCursor }
  | { type: "error"; error: ErrorObject; endTimestampMs?: number; hlsCursor?: HlsCursor }
  | { type: "stream_format_changed" };

/** bytesWritten 不包含排队中的数据，也不包含追加前已有的文件内容。 */
export function recordingFileCreated(
  filePath: string,
  stream: { readonly bytesWritten: number },
  previousBytes = 0,
): RecordingEvent {
  return {
    type: "file_created",
    filePath,
    readFileSize: () => previousBytes + stream.bytesWritten,
  };
}

export interface RecordingEngine {
  /** Validate a cached source before creating history. The next start consumes this connection. */
  prepareFlv?(input: StreamInput): Promise<void>;
  discardPreparedFlv?(): void;
  /** 在网络块到达时采样，独立于归一化、暂存及写盘进度。 */
  setDownloadObserver?(observer: (bytes: number) => void): void;
  setStartupObserver?(observer: (stage: string) => void): void;
  /** 分片流的预期数据间隔；连续流返回 0。 */
  expectedDataIntervalMs?(): number;
  /** outputPath 传 null 时为纯预览模式：拉流只产出 data 事件（预览转发），不写文件、不发 file_created。 */
  start(
    input: StreamInput,
    outputPath?: string | null,
    resume?: RecordingResumeOptions,
  ): AsyncIterable<RecordingEvent>;
  stop(): Promise<void>;
  setPreviewActive?(active: boolean): void;
  /** Shared preview attaches/detaches recording without replacing its source. */
  setRecordingActive?(active: boolean): void;
  /** Attach a recorder to an already running native source without reconnecting. */
  forkRecording?(quality: string): RecordingEngine | null;
  hasRecordingConsumers?(): boolean;
  recordingPreviewOffsetMs?(): number | null;
}
