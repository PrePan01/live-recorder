import type { DanmakuExportFormat } from '../api/danmaku';

export type PipelineStep =
  "verify" | "sidecar" | "cover" | "segment" | "audio" | "danmaku" | "convert" | "compress" | "archive";

export type PipelineRunStatus =
  "queued" | "running" | "ok" | "partial" | "failed";

export type PipelineArtifactStatus =
  "queued" | "running" | "ok" | "failed" | "skipped";

export interface PipelineArtifact {
  id: string;
  runId: string;
  step: PipelineStep;
  status: PipelineArtifactStatus;
  path: string | null;
  outputFiles?: { videoPath: string; paths: string[] };
  sizeBytes: number | null;
  error: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

export interface PipelineRun {
  id: string;
  recordingId: string;
  status: PipelineRunStatus;
  /** 运行中进度快照：服务端按步骤心跳持久化。 */
  progressStep?: string | null;
  progressPct?: number | null;
  /** 当前 progressStep 的完成百分比，未知时为 null。 */
  stepProgressPct?: number | null;
  heartbeatAt?: string | null;
  etaSeconds?: number | null;
  configSnapshot: Record<string, unknown>;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  artifacts: PipelineArtifact[];
}

export interface PipelineRunDetail {
  run: Omit<PipelineRun, "artifacts"> | null;
  artifacts: PipelineArtifact[];
}

export interface PipelineConfig {
  enabled: boolean;
  verify: boolean;
  segmentSeconds: number;
  crf: number | null;
  archiveDirectory: string;
  maxConcurrency: number;
  /** 导出音频文件开关（task #57/#58）：默认关，只影响之后触发的 run（启动时快照） */
  exportAudio: boolean;
  exportDanmaku?: boolean;
  danmakuFormats?: DanmakuExportFormat[];
  exportCover: boolean;
  outputFormat: "source" | "mp4";
  deleteSourceAfterConvert: boolean;
}
