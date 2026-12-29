import { identity } from './upload/transfer.js';
import { removeOwnedSource } from './upload/files.js';
import { youtubeManifest } from "../recorder/youtube-media.js";
import { hasPendingRecordingBuffer, recoverRecordingBuffer } from '../recorder/buffered-writer.js';
import { access, mkdir, stat, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { statSync, existsSync } from 'node:fs';
import path from 'node:path';
import type { Services } from './services.js';
import type { PipelineConfig } from '../types/index.js';
import { PipelineRepository } from '../db/repositories/pipeline.repo.js';
import { probeMediaFile } from '../recorder/integrity.js';
import { DEFAULT_PIPELINE_CONFIG } from '../types/settings.js';
import { AppError } from '../types/error.js';
import { DANMAKU_EXPORT_FORMATS, exportDanmakuFiles, type DanmakuExportFormat } from '../danmaku/export.js';
import { publishDanmakuFiles } from '../danmaku/export-files.js';
import { moveMarkerSidecar } from '../storage/recording-markers.js';
import { removeSeekIndexSidecar } from '../storage/seek-index.js';
import { extractCoverFrame, segmentFile, exportAudioToMp3, convertToMp4, compressOrRemux, archiveTo, cleanupDir } from '../recorder/pipeline-ffmpeg.js';
import { composeRunProgress } from './task-progress.js';
import type { PipelineArtifact, PipelineStep, Recording, PipelineRun, PipelineRunStatus } from '../types/index.js';

interface QueueEntry {
  recordingId: string;
  attempt: number;
  runId?: string;
}
/**
 * 后处理管线：并发 N=2 FIFO、录制主链路优先（不占录制线程）。
 * 步骤：校验 → 元数据 → 封面 → 切片 → 音频 → 弹幕 → 格式转换 → 压缩 → 归档。
 * 单步失败 → partial（保成功产物）；致命校验失败（源文件损坏）→ failed 但保留源文件。
 * 配置快照随 run 存储，改配置不追溯历史 run。
 */
export class PipelineManager {
  private queue: QueueEntry[] = [];
  private running = new Set<string>();
  private mediaChecks = new Map<string, Promise<{ ok: boolean; reason?: string; warning?: string }>>();
  /** 槽位看门狗缺省阈值：心跳超时即判挂死强制收割（正常步秒级刷心跳，不会误杀）。 */
  static readonly HEARTBEAT_TIMEOUT_MS = 10 * 60_000;
  /** 实际生效阈值：环境变量 PIPELINE_HEARTBEAT_TIMEOUT_MS 可覆盖（测试在 dev 缩短窗口实证收割；产品缺省 10min 不变，零后门）。 */
  readonly heartbeatTimeoutMs: number = (() => {
    const raw = Number(process.env.PIPELINE_HEARTBEAT_TIMEOUT_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : PipelineManager.HEARTBEAT_TIMEOUT_MS;
  })();
  private readonly aborts = new Map<string, AbortController>();
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  private log(...args: unknown[]): void {
    console.log('[pipeline]', ...args);
  }
  get busy(): boolean { return this.running.size > 0 || this.queue.length > 0; }
  private pipelineRepo: PipelineRepository;

  constructor(private services: Services) {
    this.pipelineRepo = new PipelineRepository(services.db);
  }

  get repo(): PipelineRepository {
    return this.pipelineRepo;
  }

  pipelineConfig(): PipelineConfig {
    const settings = this.services.settings.load();
    const stored = settings?.pipeline;
    return { ...structuredClone(DEFAULT_PIPELINE_CONFIG), ...stored };
  }

  /** 录制完成时入队（录制优先：仅当运行中 < N 立即执行，否则 FIFO 排队）。 */
  enqueue(recordingId: string, attempt = 0, force = false): void {
    const recording = this.services.recordings.get(recordingId);
    if (!force && recording?.filePath && hasPendingRecordingBuffer(this.services.recordingBufferDirectory, recording.filePath)) {
      this.services.recordings.update(recordingId, { pipelineStatus: 'failed' });
      this.log('buffer-pending', recordingId);
      return;
    }
    if (recording?.platform === "youtube" && recording.filePath && existsSync(youtubeManifest(recording.filePath))) {
      this.services.recordings.update(recordingId, { pipelineStatus: 'failed' });
      return;
    }
    const config = this.pipelineConfig();
    // 手动启动/继续（force）按用户意图直接跑管线；自动路径保留「未启用=not_required+触发上传」原语义。
    if (!config.enabled && !force) {
      // 未启用管线：录制保持 completed，pipelineStatus=not_required；仍触发 OpenList 自动上传（uploader 自身校验 enabled/token）。
      this.services.recordings.update(recordingId, { pipelineStatus: 'not_required' });
      void this.services.uploader.enqueue(recordingId, { automatic: true }).catch(() => undefined);
      return;
    }
    // 同录制单飞：已排队/运行中则忽略。
    if (this.running.has(recordingId) || this.queue.some((q) => q.recordingId === recordingId)) return;
    // 入队即建 run 行：调用方（启动/继续/重试）立刻拿到真实 run，不再有「run=null 像失败」的观感。
    const run = this.pipelineRepo.createRun({ recordingId, configSnapshot: { ...config, attempt } });
    this.log('enqueue', recordingId, run.id, `attempt=${attempt}`);
    this.queue.push({ recordingId, attempt, runId: run.id });
    this.services.recordings.update(recordingId, { state: 'processing', pipelineStatus: 'queued' });
    this.services.events.emit({ type: 'recording:updated', data: this.services.recordings.get(recordingId)! });
    this.pump();
  }

  /** 重试：为失败/部分成功的录制重新入队（新 run，快照当前配置）。 */
  retry(recordingId: string, force = false): { ok: boolean; run: PipelineRun | null } {
    const rec = this.services.recordings.get(recordingId);
    if (!rec || !rec.filePath || (!force && hasPendingRecordingBuffer(this.services.recordingBufferDirectory, rec.filePath))) return { ok: false, run: null };
    const existing = this.pipelineRepo.runForRecording(recordingId);
    if (existing && (existing.status === 'queued' || existing.status === 'running')) return { ok: false, run: null };
    this.enqueue(recordingId, (existing?.configSnapshot.attempt as number ?? 0) + 1, force);
    return { ok: true, run: this.pipelineRepo.runForRecording(recordingId) };
  }

  /** FIFO 泵：最多 N=2 并发，录制主链路永远不被阻塞（异步执行）。 */
  /** 删除联动/关停：取消该录制的在途任务（队列出队标失败 + 强杀在跑步骤 + 释放槽位）。 */
  cancel(recordingId: string, reason = '任务已取消'): void {
    this.log('cancel', recordingId, reason);
    const pending = this.queue.filter((q) => q.recordingId === recordingId);
    for (const q of pending) {
      if (q.runId) {
        this.pipelineRepo.setRunStatus(q.runId, 'failed', this.services.clock.iso());
        this.log('cancel-queued', recordingId, q.runId);
      }
    }
    this.queue = this.queue.filter((q) => q.recordingId !== recordingId);
    this.aborts.get(recordingId)?.abort();
    const run = this.pipelineRepo.runForRecording(recordingId);
    if (run && (run.status === 'queued' || run.status === 'running' || pending.some(entry => entry.runId === run.id))) {
      this.finish(run.id, 'failed', reason === '心跳超时强制收割');
    }
    this.running.delete(recordingId);
  }

  /** 看门狗：心跳超时的占用者强制收割（僵死不占槽），收割即可重试。 */
  checkWatchdog(): void {
    for (const recordingId of [...this.running]) {
      const run = this.pipelineRepo.runForRecording(recordingId);
      const hbRaw = run?.heartbeatAt ?? run?.startedAt ?? null;
      const hb = hbRaw ? Date.parse(hbRaw) : 0;
      if (hb > 0 && Date.now() - hb > this.heartbeatTimeoutMs) {
        this.log('watchdog-reap', recordingId, run?.id ?? '-', `heartbeat=${hbRaw}`);
        this.cancel(recordingId, '心跳超时强制收割');
      }
    }
  }

  private ensureWatchdog(): void {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      try {
        this.checkWatchdog();
      } catch {
        // 看门狗自身异常不影响管线
      }
    }, 60_000);
    this.watchdogTimer.unref?.();
  }

  private pump(): void {
    let maxConcurrency = 2;
    try {
      const configured = this.pipelineConfig().maxConcurrency;
      // ffmpeg/post-processing competes with the recorder for disk and CPU.
      // Do not interrupt existing runs; simply stop dispatching additional work
      // while any live recording is active.
      maxConcurrency = this.services.manager.activeRoomIds().length > 0 ? 1 : configured;
    } catch {
      // 服务关闭中：不再派发新任务。
      return;
    }
    while (this.running.size < maxConcurrency && this.queue.length > 0) {
      const entry = this.queue.shift()!;
      if (this.running.has(entry.recordingId)) continue;
      this.running.add(entry.recordingId);
      this.log('dispatch', entry.recordingId, entry.runId ?? '-');
      this.ensureWatchdog();
      void this.run(entry);
    }
  }

  private async run(entry: QueueEntry): Promise<void> {
    const controller = new AbortController();
    this.aborts.set(entry.recordingId, controller);
    this.log('run-start', entry.recordingId, entry.runId ?? '-');
    try {
      await this.runInner(entry, entry.runId, controller.signal);
      if (entry.runId) this.finishInterruptedArtifacts(entry.runId);
      this.log('run-finish', entry.recordingId, entry.runId ?? '-');
    } catch (err) {
      // 服务关闭/管线异常：静默收束（管线非关键路径）；取消态只记日志不告警。
      this.log('run-error', entry.recordingId, entry.runId ?? '-', controller.signal.aborted ? 'cancelled' : (err instanceof Error ? err.message : 'unknown'));
    } finally {
      // A cancelled attempt can settle after its replacement has already started.
      if (this.aborts.get(entry.recordingId) === controller) {
        this.aborts.delete(entry.recordingId);
        this.running.delete(entry.recordingId);
      }
      this.pump();
    }
  }

  /** 收束服务重启前遗留、但本次未继续执行到的步骤，避免详情页永远显示“运行中”。 */
  private finishInterruptedArtifacts(runId: string): void {
    for (const artifact of this.pipelineRepo.listArtifacts(runId)) {
      if (artifact.status === 'queued' || artifact.status === 'running') {
        this.pipelineRepo.setArtifact(artifact.id, {
          status: 'failed',
          error: '服务重启中断，可重试',
          endedAt: this.services.clock.iso(),
        });
      }
    }
  }

  /** 复用既有步骤产物（续跑）或新建；顺带推进进度（步骤名/百分比/心跳/ETA）并推送事件。 */
  private stepStart(run: PipelineRun, step: PipelineStep, signal?: AbortSignal): PipelineArtifact {
    // 步界取消检查：删除联动/看门狗收割后不再开新步。
    signal?.throwIfAborted();
    const existing = this.pipelineRepo.listArtifacts(run.id).find((a) => a.step === step);
    const art = existing ?? this.pipelineRepo.createArtifact({ runId: run.id, step });
    this.publishStepProgress(run, step, null, true);
    return art;
  }

  private publishStepProgress(run: PipelineRun, step: PipelineStep, ratio: number | null, estimateEta = false): void {
    const progressPct = composeRunProgress(this.pipelineRepo.listArtifacts(run.id), step, ratio ?? 0);
    const elapsed = run.startedAt ? Math.max(1, this.services.clock.now() - Date.parse(run.startedAt)) : 1;
    this.pipelineRepo.setRunProgress(run.id, {
      progressStep: step,
      progressPct,
      stepProgressPct: ratio === null ? null : Math.round(ratio * 100),
      heartbeatAt: this.services.clock.iso(),
      etaSeconds: estimateEta && progressPct > 0 ? Math.round(((elapsed / progressPct) * (100 - progressPct)) / 1000) : null,
    });
    const fresh = this.pipelineRepo.getRun(run.id);
    if (fresh) {
      this.services.events.emit({ type: 'pipeline:updated', data: { run: fresh, artifacts: fresh.artifacts } });
    }
  }

  private stepProgressReporter(run: PipelineRun, step: PipelineStep, signal?: AbortSignal) {
    let lastReportedAt = -Infinity;
    return (processed: number, total: number) => {
      const now = this.services.clock.now();
      if (signal?.aborted || now - lastReportedAt < 1_000) return;
      lastReportedAt = now;
      const ratio = Number.isFinite(total) && total > 0 && Number.isFinite(processed)
        ? Math.max(0, Math.min(0.99, processed / total))
        : null;
      this.publishStepProgress(run, step, ratio);
    };
  }

  /** 跳步判定=状态 ok 且产物有效（存在且非空）；无产物步骤只看状态。 */
  private stepDone(art: PipelineArtifact): boolean {
    if (art.status !== 'ok') return false;
    const paths = art.outputFiles?.paths ?? (art.path ? [art.path] : []);
    return paths.every(file => {
      try {
        return statSync(file).size > 0;
      } catch {
        return false;
      }
    });
  }

  /**
   * Reused historical artifacts must match the recording's previously trusted
   * manifest identity. Never register/replace their fingerprint here.
   */
  private async verifyReusedArtifact(
    recordingId: string,
    artifact: PipelineArtifact,
    label: string,
    file: string,
  ): Promise<{ outPath: string; sizeBytes: number }> {
    const check = await this.services.recordingFiles.verifyTrackedVideoFile(recordingId, file);
    if (check.ok) return { outPath: file, sizeBytes: check.sizeBytes };
    const message = `历史${label}产物身份校验失败：${check.reason}，已保留原文件与可信记录`;
    this.pipelineRepo.setArtifact(artifact.id, {
      status: 'failed',
      error: message,
      endedAt: this.services.clock.iso(),
    });
    throw new Error(message);
  }

  /** Find an already trusted, identity-verified file for fallback after a bad reused artifact. */
  private async findTrustedRecordingFile(
    recordingId: string,
    excludedPath: string,
  ): Promise<{ path: string; sizeBytes: number } | null> {
    const manifest = this.services.recordingFiles.manifestEntries(recordingId);
    for (const row of manifest) {
      if (row.path === excludedPath || row.state !== 'present') continue;
      const check = await this.services.recordingFiles.verifyTrackedVideoFile(recordingId, row.path);
      if (check.ok) return { path: row.path, sizeBytes: check.sizeBytes };
    }
    return null;
  }

  private configForRun(run: PipelineRun): PipelineConfig {
    // Every queued run already has a complete snapshot.  Keep explicit defaults
    // for pre-snapshot rows created by older versions.
    return {
      ...structuredClone(DEFAULT_PIPELINE_CONFIG),
      ...(run.configSnapshot as Partial<PipelineConfig>),
    };
  }

  private async exportDanmaku(run: PipelineRun, filePath: string, formats: DanmakuExportFormat[], media: PipelineMedia, signal?: AbortSignal): Promise<PipelineArtifact> {
    const artifact = this.stepStart(run, 'danmaku', signal);
    if (artifact.outputFiles?.paths.length === formats.length && this.stepDone(artifact)) return artifact;
    if (!formats.length) {
      this.pipelineRepo.setArtifact(artifact.id, { status: 'skipped', error: '未选择弹幕导出格式', endedAt: this.services.clock.iso() });
      return this.pipelineRepo.artifact(artifact.id)!;
    }
    this.pipelineRepo.setArtifact(artifact.id, { status: 'running', error: null, startedAt: this.services.clock.iso() });
    try {
      const onProgress = this.stepProgressReporter(run, 'danmaku', signal);
      const { paths } = await exportDanmakuFiles(filePath, {
        directory: path.dirname(filePath), formats,
        durationMs: media.durationMs ?? Infinity,
        width: media.width ?? 1920, height: media.height ?? 1080,
        opacity: 0.9, density: 40,
      }, { signal, onProgress: () => onProgress(0, 0) });
      try {
        const stats = await Promise.all(paths.map(file => stat(file)));
        signal?.throwIfAborted();
        this.pipelineRepo.setArtifact(artifact.id, {
          status: 'ok', path: paths[0]!, outputFiles: { videoPath: filePath, paths },
          sizeBytes: stats.reduce((total, info) => total + info.size, 0), endedAt: this.services.clock.iso(),
        });
      } catch (error) {
        await Promise.allSettled(paths.map(file => unlink(file)));
        throw error;
      }
    } catch (error) {
      signal?.throwIfAborted();
      this.pipelineRepo.setArtifact(artifact.id, {
        status: error instanceof AppError && error.code === 'RECORDING_EMPTY' ? 'skipped' : 'failed',
        error: error instanceof Error ? error.message : '弹幕导出失败', endedAt: this.services.clock.iso(),
      });
    }
    return this.pipelineRepo.artifact(artifact.id)!;
  }

  private async alignDanmakuOutput(artifact: PipelineArtifact, filePath: string, signal?: AbortSignal): Promise<boolean> {
    const output = artifact.outputFiles;
    if (!output || output.videoPath === filePath) return true;
    signal?.throwIfAborted();
    const previous = path.parse(output.videoPath);
    const current = path.parse(filePath);
    if (previous.dir === current.dir && previous.name === current.name) {
      // A container-only change leaves the subtitle names valid.
      this.pipelineRepo.setArtifact(artifact.id, { outputFiles: { ...output, videoPath: filePath } });
      return true;
    }
    let paths: string[] = [];
    try {
      paths = await publishDanmakuFiles(output.paths, filePath);
      signal?.throwIfAborted();
      this.pipelineRepo.setArtifact(artifact.id, {
        path: paths[0]!, outputFiles: { paths, videoPath: filePath },
      });
    } catch (error) {
      await Promise.allSettled(paths.map(file => unlink(file)));
      signal?.throwIfAborted();
      this.pipelineRepo.setArtifact(artifact.id, {
        status: 'failed', error: `更新弹幕文件名失败：${error instanceof Error ? error.message : String(error)}`,
        endedAt: this.services.clock.iso(),
      });
      return false;
    }
    await Promise.allSettled(output.paths.map(file => unlink(file)));
    return true;
  }

  private async runInner(entry: QueueEntry, resumeRunId?: string, signal?: AbortSignal): Promise<void> {
    const encodingMode = this.services.settings.load()?.encodingMode ?? "auto";
    const recording = this.services.recordings.get(entry.recordingId);
    let run: PipelineRun;
    if (resumeRunId) {
      run = this.pipelineRepo.getRun(resumeRunId)!;
    } else if (entry.runId) {
      run = this.pipelineRepo.getRun(entry.runId)!;
    } else {
      const currentConfig = this.pipelineConfig();
      run = this.pipelineRepo.createRun({ recordingId: entry.recordingId, configSnapshot: { ...currentConfig, attempt: entry.attempt } });
    }
    const config = this.configForRun(run);
    this.pipelineRepo.setRunStatus(run.id, 'running');
    this.services.recordings.update(entry.recordingId, { state: 'processing', pipelineStatus: 'running' });
    this.services.events.emit({ type: 'recording:updated', data: this.services.recordings.get(entry.recordingId)! });

    let finalStatus: PipelineRunStatus = 'ok';
    try {
      if (!recording || !recording.filePath) throw new Error('recording 无文件');

      // ① verify：ffprobe 校验源文件可播（损坏 → failed，保留源文件）。
      // verify 开关门控（默认开，关=本步 skipped 不探测，run 快照语义——task #73 修「说谎开关」）。
    const verify = this.stepStart(run, 'verify', signal);
      if (config.verify) {
        this.pipelineRepo.setArtifact(verify.id, { status: 'running', startedAt: this.services.clock.iso() });
        const integrity = await this.services.verificationQueue.verify(recording);
        signal?.throwIfAborted();
        if (integrity.outcome === 'failed') {
          this.pipelineRepo.setArtifact(verify.id, { status: 'failed', error: integrity.detail, endedAt: this.services.clock.iso() });
          this.finish(run.id, 'failed');
          return;
        }
        if (integrity.outcome === 'unverifiable') {
          // Continue usable media as before, but never cache an unperformed check as success.
          this.pipelineRepo.setArtifact(verify.id, { status: 'failed', error: integrity.detail, endedAt: this.services.clock.iso() });
          finalStatus = 'partial';
        } else {
          this.pipelineRepo.setArtifact(verify.id, { status: 'ok', error: null, endedAt: this.services.clock.iso() });
        }
      } else {
        this.pipelineRepo.setArtifact(verify.id, { status: 'skipped', endedAt: this.services.clock.iso() });
      }

      // ② sidecar：写入元数据（真实时长/片段数/清晰度/大小）。
    const sidecar = this.stepStart(run, 'sidecar', signal);
      this.pipelineRepo.setArtifact(sidecar.id, { status: 'running', startedAt: this.services.clock.iso() });
      const sourceIdentity = identity(recording.filePath);
      const st = await stat(recording.filePath);
      const formats = config.exportDanmaku === true && Array.isArray(config.danmakuFormats)
        ? DANMAKU_EXPORT_FORMATS.filter(format => config.danmakuFormats?.includes(format)) : [];
      const media = await probePipelineMedia(recording.filePath, formats.includes('ass'));
      // 元数据整替=先并后写：保留其他写点已落的键（如导出编码面 actualEncoder/fallbackReason）。
      const metadata = {
        ...(this.services.recordings.get(recording.id)?.metadata ?? {}),
        durationMs: media.durationMs,
        segmentCount: recording.platform === "youtube" ? (recording.metadata?.segmentCount ?? 1) : 1,
        quality: recording.quality ?? null,
        size: st.size,
      };
      signal?.throwIfAborted();
      this.services.recordings.update(recording.id, { metadata });
      this.pipelineRepo.setArtifact(sidecar.id, { status: 'ok', sourceIdentity, path: recording.filePath, sizeBytes: st.size, endedAt: this.services.clock.iso() });

      // ③ cover：封面帧（可选，失败不阻断；exportCover 默认开，关=本步 skipped 不执行——task #71，run 快照语义同 exportAudio）。
    const coverArt = this.stepStart(run, 'cover', signal);
      if (config.exportCover) {
        const coverDir = path.join(path.dirname(recording.filePath), '.covers');
        await mkdir(coverDir, { recursive: true });
        const cover = this.stepDone(coverArt) && coverArt.path ? { coverPath: coverArt.path, sizeBytes: coverArt.sizeBytes ?? 0 } : await extractCoverFrame(recording.filePath, coverDir, path.basename(recording.filePath).replace(/\.[^.]+$/, ''));
        signal?.throwIfAborted();
        if (cover) {
          this.services.recordings.update(recording.id, { coverPath: cover.coverPath });
        }
        this.pipelineRepo.setArtifact(coverArt.id, cover ? { status: 'ok', path: cover.coverPath, sizeBytes: cover.sizeBytes, endedAt: this.services.clock.iso() } : { status: 'skipped', endedAt: this.services.clock.iso() });
      } else {
        this.pipelineRepo.setArtifact(coverArt.id, { status: 'skipped', endedAt: this.services.clock.iso() });
      }

      // ④ segment：切片（segmentSeconds>0 时）。
      if (config.segmentSeconds > 0) {
        const segDir = path.join(path.dirname(recording.filePath), '.segments');
        await mkdir(segDir, { recursive: true });
    const segArt = this.stepStart(run, 'segment', signal);
        this.pipelineRepo.setArtifact(segArt.id, { status: 'running', startedAt: this.services.clock.iso() });
        const seg = this.stepDone(segArt) && segArt.path ? { segments: [segArt.path] } : await segmentFile(recording.filePath, segDir, path.basename(recording.filePath).replace(/\.[^.]+$/, ''), config.segmentSeconds);
        signal?.throwIfAborted();
        if (seg) {
          this.pipelineRepo.setArtifact(segArt.id, { status: 'ok', path: seg.segments[0] ?? null, sizeBytes: seg.segments.length, endedAt: this.services.clock.iso() });
        } else {
          this.pipelineRepo.setArtifact(segArt.id, { status: 'failed', error: '切片失败', endedAt: this.services.clock.iso() });
          finalStatus = 'partial';
        }
      }

      // ④b audio：导出音频（pipeline.exportAudio，默认关——评估稿 c0e54a5f）。
      // 吃源文件：此时 recording.filePath 尚未被 compress 更新，避免 crf 压缩的音频二次世代损失；失败隔离同 compress 口径。
      if (config.exportAudio) {
    const audioArt = this.stepStart(run, 'audio', signal);
        this.pipelineRepo.setArtifact(audioArt.id, { status: 'running', startedAt: this.services.clock.iso() });
        const audio = this.stepDone(audioArt) && audioArt.path ? { ok: true as const, outPath: audioArt.path, sizeBytes: audioArt.sizeBytes ?? 0 } : await exportAudioToMp3(recording.filePath);
        signal?.throwIfAborted();
        if (audio.ok) {
          this.pipelineRepo.setArtifact(audioArt.id, { status: 'ok', path: audio.outPath!, sizeBytes: audio.sizeBytes!, endedAt: this.services.clock.iso() });
        } else {
          const reason = audio.reason === 'no_audio' ? '源文件无音轨，无法导出音频' : '音频转码失败，保留源文件';
          this.pipelineRepo.setArtifact(audioArt.id, { status: 'failed', error: reason, endedAt: this.services.clock.iso() });
          finalStatus = 'partial';
          // 失败不静默（同 compress 口径）：仅本步 partial，视频产物/其余步骤/上传不受影响。
          this.services.alerts.create({
            level: 'warning',
            source: 'pipeline',
            message: `音频导出失败（${reason}），视频产物与上传不受影响（${recording.id}）`,
            occurredAt: this.services.clock.iso(),
          });
        }
      }

      const danmaku = config.exportDanmaku === true
        ? await this.exportDanmaku(run, recording.filePath, formats, media, signal) : null;
      if (danmaku?.status === 'failed') finalStatus = 'partial';

      // ⑤ convert：格式转换独立于压缩；产物校验完成前不触碰源文件。
      {
        const convertArt = this.stepStart(run, 'convert', signal);
        const ext = path.extname(recording.filePath).toLowerCase();
        if (config.outputFormat !== 'mp4') {
          this.pipelineRepo.setArtifact(convertArt.id, { status: 'skipped', error: '保留原格式', endedAt: this.services.clock.iso() });
        } else if (ext === '.mp4') {
          this.pipelineRepo.setArtifact(convertArt.id, { status: 'skipped', error: '源文件已是 MP4', endedAt: this.services.clock.iso() });
        } else {
          this.pipelineRepo.setArtifact(convertArt.id, { status: 'running', startedAt: this.services.clock.iso() });
          const reportProgress = this.stepProgressReporter(run, 'convert', signal);
          const space = await this.services.diskGuard.inspect(path.dirname(recording.filePath));
          // 转换写同目录临时文件；可用空间不足时在启动 ffmpeg 前失败，源文件不会被触碰。
          let converted: { outPath: string; sizeBytes: number } | null = null;
          let reusedConvert = false;
          if (space.totalBytes > 0 && space.freeBytes < st.size) {
            converted = null;
          } else if (this.stepDone(convertArt) && convertArt.path) {
            // 历史产物只能按原有可信清单验证后复用；不重新登记指纹。
            converted = await this.verifyReusedArtifact(
              recording.id,
              convertArt,
              '格式转换',
              convertArt.path,
            );
            reusedConvert = true;
          } else {
            converted = await convertToMp4(recording.filePath, {
              normalizeAudio: metadata.flvAudioChanged === true,
              ...(signal ? { signal } : {}),
              onProgress: ({ outTimeMs }) => reportProgress(outTimeMs, metadata.durationMs ?? 0),
            });
          }
          signal?.throwIfAborted();
          if (converted) {
            const sourcePath = recording.filePath;
            const sourceBase = path.basename(sourcePath, path.extname(sourcePath));
            const outBase = path.basename(converted.outPath, path.extname(converted.outPath));
            this.services.recordings.update(recording.id, {
              filePath: converted.outPath,
              fileSizeBytes: converted.sizeBytes,
              // 标题=文件名恒等式：原本相等才随产物基名同步（含撞名序号）；默认命名（标题≠基名）不动标题。
              ...(recording.streamTitle === sourceBase ? { streamTitle: outBase } : {}),
            });
            await this.services.danmaku.moveSidecar(recording.id, sourcePath, converted.outPath);
            await moveMarkerSidecar(sourcePath, converted.outPath);
            recording.filePath = converted.outPath;
            if (!reusedConvert)
              await this.services.recordingFiles.trackVideoFile(recording.id, converted.outPath, 'primary');
            this.pipelineRepo.setArtifact(convertArt.id, { status: 'ok', error: null, path: converted.outPath, sizeBytes: converted.sizeBytes, endedAt: this.services.clock.iso() });
            // Keep the original bytes as the recovery target while a spool remains.
            if (config.deleteSourceAfterConvert && !hasPendingRecordingBuffer(this.services.recordingBufferDirectory, sourcePath)) {
              try {
                await removeOwnedSource(sourcePath, sourceIdentity, () =>
                  this.services.recordings.get(recording.id)?.filePath === converted.outPath &&
                  !this.services.recordings.hasOtherOwner(recording.id, sourcePath));
                // 定位索引跟随 FLV 字节偏移：源没了索引一并清（转出的 MP4 用不上它）。
                await removeSeekIndexSidecar(sourcePath);
                this.services.recordingFiles.untrackVideoFile(recording.id, sourcePath);
              } catch {
                finalStatus = 'partial';
                this.services.alerts.create({
                  level: 'warning',
                  source: 'pipeline',
                  message: `已转为 MP4，但删除源文件失败（${recording.id}）`,
                  occurredAt: this.services.clock.iso(),
                });
              }
            }
          } else {
            this.pipelineRepo.setArtifact(convertArt.id, { status: 'failed', error: '格式转换失败，已保留并使用源文件', endedAt: this.services.clock.iso() });
            finalStatus = 'partial';
          }
        }
      }

      // ⑥ compress：只做重编码；未启用时明确跳过。
      {
    const compArt = this.stepStart(run, 'compress', signal);
        if (config.crf === null) {
          this.pipelineRepo.setArtifact(compArt.id, { status: 'skipped', endedAt: this.services.clock.iso() });
        } else {
          this.pipelineRepo.setArtifact(compArt.id, { status: 'running', startedAt: this.services.clock.iso() });
          const reportProgress = this.stepProgressReporter(run, 'compress', signal);
          let comp: { outPath: string; sizeBytes: number; actualEncoder?: string; fallbackReason?: string | null } | null = null;
          let reusedComp = false;
          if (this.stepDone(compArt) && compArt.path) {
            try {
              comp = await this.verifyReusedArtifact(
                recording.id,
                compArt,
                '压缩',
                compArt.path,
              );
              reusedComp = true;
            } catch (error) {
              // 上一次运行可能已把 recording.filePath 切到被替换的压缩产物；
              // 失败时回退到仍可信的源/转换文件，避免后续步骤继续使用未验证文件。
              if (recording.filePath === compArt.path) {
                const fallback = await this.findTrustedRecordingFile(recording.id, compArt.path);
                if (fallback) {
                  this.services.recordings.update(recording.id, {
                    filePath: fallback.path,
                    fileSizeBytes: fallback.sizeBytes,
                  });
                  recording.filePath = fallback.path;
                }
              }
              throw error;
            }
          } else {
            comp = await compressOrRemux(recording.filePath, config.crf, {
              encodingMode,
              onEncoder: ({ actualEncoder, fallbackReason }) => {
                this.pipelineRepo.setArtifact(compArt.id, { actualEncoder, fallbackReason });
                const fresh = this.pipelineRepo.getRun(run.id);
                if (fresh) this.services.events.emit({ type: 'pipeline:updated', data: { run: fresh, artifacts: this.pipelineRepo.listArtifacts(run.id) } });
              },
              ...(signal ? { signal } : {}),
              onProgress: ({ outTimeMs }) => reportProgress(outTimeMs, metadata.durationMs ?? 0),
            });
          }
          signal?.throwIfAborted();
          if (comp) {
            // 成功后只切换后续步骤的输入，始终保留源文件。
            if (!reusedComp || recording.filePath !== comp.outPath) {
              const sourcePath = recording.filePath;
              this.services.recordings.update(recording.id, { filePath: comp.outPath, fileSizeBytes: comp.sizeBytes });
              await this.services.danmaku.moveSidecar(recording.id, sourcePath, comp.outPath);
              await moveMarkerSidecar(sourcePath, comp.outPath);
              recording.filePath = comp.outPath;
            }
            if (!reusedComp) {
              await this.services.recordingFiles.trackVideoFile(recording.id, comp.outPath, 'primary');
              this.pipelineRepo.setArtifact(compArt.id, { status: 'ok', error: null, path: comp.outPath, sizeBytes: comp.sizeBytes, endedAt: this.services.clock.iso(), actualEncoder: comp.actualEncoder ?? null, fallbackReason: comp.fallbackReason ?? null });
            } else {
              this.pipelineRepo.setArtifact(compArt.id, { status: 'ok', error: null, endedAt: this.services.clock.iso() });
            }
          } else {
            this.pipelineRepo.setArtifact(compArt.id, { status: 'failed', error: '压缩失败，已保留并使用源文件', endedAt: this.services.clock.iso() });
            finalStatus = 'partial';
            // #229 ①压缩失败告警降级：明确告知上传的将是源文件（不缩容），不静默。
            this.services.alerts.create({
              level: 'warning',
              source: 'pipeline',
              message: `压缩/转封装失败，将上传源文件（${recording.id}）`,
              occurredAt: this.services.clock.iso(),
            });
          }
        }
      }

      if (danmaku?.status === 'ok' && !(await this.alignDanmakuOutput(danmaku, recording.filePath, signal))) {
        finalStatus = 'partial';
      }

      // ⑥ archive：归档（copy 到归档目录，保留源文件）。
      if (config.archiveDirectory) {
    const archArt = this.stepStart(run, 'archive', signal);
        const reusePath = this.stepDone(archArt) && archArt.path ? archArt.path : null;
        this.pipelineRepo.setArtifact(archArt.id, { status: 'running', startedAt: this.services.clock.iso() });
        const reportProgress = this.stepProgressReporter(run, 'archive', signal);
        let archived: string | null = null;
        let reusedArchive = false;
        let reusedSize = 0;
        if (reusePath) {
          // 历史归档只能校验后复用，不重新登记指纹，也不覆盖被替换的归档文件。
          const verified = await this.verifyReusedArtifact(
            recording.id,
            archArt,
            '归档',
            reusePath,
          );
          archived = verified.outPath;
          reusedSize = verified.sizeBytes;
          reusedArchive = true;
        } else {
          archived = await archiveTo(recording.filePath, config.archiveDirectory, reportProgress, signal);
        }
        signal?.throwIfAborted();
        if (archived) {
          if (!reusedArchive) {
            await this.services.recordingFiles.trackVideoFile(recording.id, archived, 'derived');
          }
          this.pipelineRepo.setArtifact(archArt.id, {
            status: 'ok',
            error: null,
            path: archived,
            sizeBytes: reusedArchive
              ? reusedSize
              : (await stat(archived as string).catch(() => ({ size: 0 }))).size,
            endedAt: this.services.clock.iso(),
          });
        } else {
          this.pipelineRepo.setArtifact(archArt.id, { status: 'failed', error: '归档失败', endedAt: this.services.clock.iso() });
          finalStatus = 'partial';
        }
      }

      signal?.throwIfAborted();
      this.finish(run.id, finalStatus);
    } catch (err) {
      if (signal?.aborted) return; // cancel already settled this run; never overwrite a replacement.
      const message = err instanceof Error ? err.message : '管线异常';
      // 管线异常：保留源文件，标记 failed（源文件完好）。
      this.services.recordings.update(entry.recordingId, { state: 'completed', pipelineStatus: 'failed' });
      this.finish(run.id, 'failed');
      this.services.alerts.create({ level: 'warning', source: 'pipeline', message: `后处理管线失败（${entry.recordingId}）：${message}`, occurredAt: this.services.clock.iso() });
    }
  }

  /** 手动处理前重试补写；存储已恢复时无需重启应用。并发点击共享同一次补写。 */
  async quickMediaCheck(filePath: string): Promise<{ ok: boolean; reason?: string; warning?: string }> {
    const key = path.resolve(filePath);
    const existing = this.mediaChecks.get(key);
    if (existing) return existing;
    const check = this.checkAndRecoverMedia(key);
    this.mediaChecks.set(key, check);
    try {
      return await check;
    } finally {
      this.mediaChecks.delete(key);
    }
  }

  private async checkAndRecoverMedia(filePath: string): Promise<{ ok: boolean; reason?: string; warning?: string }> {
    let warning: string | undefined;
    if (hasPendingRecordingBuffer(this.services.recordingBufferDirectory, filePath)) {
      try {
        // Replay may extend a partially written file, so its seek index must be rebuilt.
        await removeSeekIndexSidecar(filePath);
        const bytes = await recoverRecordingBuffer(this.services.recordingBufferDirectory, filePath);
        this.log('buffer-recovered', filePath, `replayedBytes=${bytes}`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.log('buffer-recovery-failed', filePath, reason);
        warning = `暂存补写失败：${reason}；将处理已保存的录像，内容可能不完整，未补写的暂存已保留`;
      }
    }
    const st = await stat(filePath).catch(() => null);
    if (!st?.isFile() || st.size === 0) return { ok: false, reason: '文件为空或不存在' };
    try { await access(filePath, constants.R_OK); }
    catch { return { ok: false, reason: '录像文件不可读取，请检查存储设备与读取权限' }; }
    return warning ? { ok: true, warning } : { ok: true };
  }

  /** 断点续跑：已完成且产物有效的步骤跳过，缺损步骤从该步重跑（用原 run 配置快照）。 */
  async resumeRunById(runId: string, allowPendingBuffer = false): Promise<boolean> {
    const run = this.pipelineRepo.getRun(runId);
    if (!run || run.status === 'ok' || run.status === 'failed') return false;
    const rec = this.services.recordings.get(run.recordingId);
    if (!rec || !rec.filePath || (!allowPendingBuffer && hasPendingRecordingBuffer(this.services.recordingBufferDirectory, rec.filePath))) return false;
    if (this.running.has(run.recordingId) || this.queue.some((entry) => entry.recordingId === run.recordingId)) return false;
    const entry: QueueEntry = { recordingId: run.recordingId, attempt: (run.configSnapshot.attempt as number | undefined) ?? 0 };
    // Recovery must share the normal FIFO and concurrency ceiling: a restart
    // can otherwise launch every orphaned ffmpeg job at once.
    this.queue.push({ ...entry, runId: run.id });
    this.services.recordings.update(run.recordingId, { state: 'processing', pipelineStatus: 'queued' });
    this.services.events.emit({ type: 'recording:updated', data: this.services.recordings.get(run.recordingId)! });
    this.pump();
    return true;
  }

  private finish(runId: string, status: PipelineRunStatus, notify = true): void {
    const previous = this.pipelineRepo.getRun(runId);
    const terminal = previous && ['ok', 'partial', 'failed'].includes(previous.status);
    this.pipelineRepo.setRunStatus(runId, status, this.services.clock.iso());
    const run = this.pipelineRepo.getRun(runId);
    if (run) {
      if (notify && !terminal && ['ok', 'partial', 'failed'].includes(status)) {
        const recording = this.services.recordings.get(run.recordingId);
        if (recording) void this.services.notifier.notify(status === 'ok' ? 'pipeline_completed' : 'pipeline_failed', recording.roomId, { title: recording.roomName, platform: recording.platform }).catch(() => undefined);
      }
      // 同步 recordings.pipelineStatus 与 state。
      const pipelineStatus = status === 'ok' ? 'ok' : status === 'partial' ? 'partial' : status === 'failed' ? 'failed' : 'queued';
      this.services.recordings.update(run.recordingId, { state: 'completed', pipelineStatus });
      this.services.events.emit({ type: 'recording:updated', data: this.services.recordings.get(run.recordingId)! });
      // 管线完成（ok/partial）后触发 OpenList 上传（若启用）。
      if (status === 'ok' || status === 'partial') {
        void this.services.uploader.enqueue(run.recordingId, { automatic: true }).catch(() => undefined);
      }
    }
  }
}

interface PipelineMedia { durationMs: number | null; width?: number; height?: number }

async function probePipelineMedia(filePath: string, dimensions: boolean): Promise<PipelineMedia> {
  const result = await probeMediaFile<{
    format?: { duration?: string };
    streams?: Array<{ width?: number; height?: number }>;
  }>(filePath, dimensions
    ? ['-select_streams', 'v:0', '-show_entries', 'format=duration:stream=width,height']
    : ['-show_entries', 'format=duration']);
  if (result.outcome !== 'ok') return { durationMs: null };
  const durationMs = Math.round(Number(result.data.format?.duration) * 1000);
  const { width, height } = result.data.streams?.[0] ?? {};
  return {
    durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null,
    ...(width && width > 0 && height && height > 0 ? { width, height } : {}),
  };
}

export type { Recording };
