import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Services } from '../../core/services.js';
import type { Recording } from '../../types/index.js';
import { AppError } from '../../types/error.js';
import type { NativeTrash, TrashMoveResult } from '../native-trash.js';
import {
  manifestStructureProblem,
  pendingFilesProblem,
  presentManifest,
  recordingSafetyReason,
  verifyExecutionFiles,
} from '../recording-file-guard.js';
import { batchTrustProblem } from './storage-cleanup-batch.js';
import {
  batchRoomOrder,
  firstNeededBatchId,
  sortBatchPriority,
  type PlanOverrides,
  type PlanResult,
} from './storage-cleanup-plan.js';
import type { StorageCleanupRepo } from './storage-cleanup.repo.js';
import type {
  OccupancyState,
  OccupancyWatch,
  StorageOccupancyService,
} from './storage-occupancy.js';
import {
  parseJsonArray,
  type BatchItemRow,
  type BatchPreviewFile,
  type BatchView,
  type ResultInput,
} from './storage-cleanup-types.js';

export interface ExecutorHost {
  services: Services;
  repo: StorageCleanupRepo;
  occupancy: StorageOccupancyService;
  native(): NativeTrash;
  iso(): string;
  pauseState(): { paused: boolean; reason: string | null; enabled: boolean };
  /** Persist a pause so an uncertain outcome survives restarts and triggers. */
  setPaused(paused: boolean, reason: string | null): void;
  emitUpdated(batchId?: string | null): void;
  isStopped(batchId: string): boolean;
  isDisposed(): boolean;
  clearStopped(batchId: string): void;
  epoch(): number;
  isResetting(): boolean;
  planSelection(overrides?: PlanOverrides, state?: OccupancyState): Promise<PlanResult>;
  createBatchFromPlan(plan: PlanResult): Promise<BatchView | null>;
  replanAfterBatch(): Promise<void>;
  batchItems(batchId: string): BatchItemRow[];
  recordItemNotMoved(batchId: string, item: BatchItemRow, reason: string): void;
  recordResult(input: ResultInput): void;
  setLastReason(reason: string | null): void;
}

interface ItemOutcome {
  fatal: boolean;
  failed: boolean;
  movedBytes: number;
  movedPaths: string[];
  reason?: string;
  refresh?: boolean;
  /** The outcome cannot be trusted; auto-cleanup must stay paused until reviewed. */
  pause?: boolean;
}

const UNCERTAIN_REASON =
  '回收站移动结果不确定，已停止本轮清理并暂停自动清理，录像进入待核对';

const UNSTABLE_REASON =
  '文件状态持续变化，无法获得一致的占用核对结果，已停止本轮清理，录像均已保留';

function recordingStateChanged(before: Recording, after: Recording): boolean {
  return (
    before.state !== after.state ||
    before.filePath !== after.filePath ||
    before.fileSizeBytes !== after.fileSizeBytes ||
    before.endedAt !== after.endedAt ||
    before.pipelineStatus !== after.pipelineStatus ||
    before.highlightExportPending !== after.highlightExportPending ||
    before.roomId !== after.roomId
  );
}

export class StorageCleanupExecutor {
  constructor(private readonly host: ExecutorHost) {}

  private get services() {
    return this.host.services;
  }

  private get repo() {
    return this.host.repo;
  }

  async executeBatch(batchId: string): Promise<void> {
    const epoch = this.host.epoch();
    const stale = () => this.host.isResetting() || this.host.epoch() !== epoch;
    if (this.host.isDisposed()) return;
    const items = this.host.batchItems(batchId);
    // Re-check that this batch is still trustworthy before touching any file:
    // a historical row without a bound policy version or without a verified
    // file snapshot must be re-planned, never executed.
    const row = this.repo.getBatch(batchId);
    const trust = row
      ? batchTrustProblem(this.repo.policyVersion(), row, items)
      : '批次已不存在，本轮清理已停止';
    if (trust) {
      if (!stale()) {
        this.repo.setBatchStatus(
          batchId,
          'executing',
          'completed',
          `${trust}，未移动任何文件`,
          this.host.iso(),
        );
        this.host.emitUpdated(batchId);
      }
      return;
    }
    const endedAt = new Map<string, string | null>();
    for (const item of items) {
      endedAt.set(
        item.recording_id,
        this.services.recordings.get(item.recording_id)?.endedAt ?? null,
      );
    }
    let fatalReason: string | null = null;
    let dirty = false;
    let unsubscribe: (() => void) | undefined;
    let liveState: OccupancyState | undefined;
    let watch: OccupancyWatch | null = null;
    let globalHeld = 0;
    let heldByRoom = new Map<string, number>();
    let heldByRecording = new Map<string, number>();
    try {
      const availability = await this.host.native().availability();
      if (!availability.available) {
        fatalReason = availability.reason ?? '本机回收站助手不可用';
        for (const item of items) this.host.recordItemNotMoved(batchId, item, fatalReason);
      } else {
        const refreshLive = async (): Promise<boolean> => {
          dirty = false;
          const result = await this.host.occupancy.collectConsistent();
          if (!result) {
            // Without a directory-consistent snapshot no quota decision is
            // trustworthy; the caller stops this round instead of moving files.
            watch = null;
            return false;
          }
          const next = result.state;
          liveState = next;
          for (const [recordingId, entry] of next.recordings)
            endedAt.set(recordingId, entry.recording.endedAt ?? null);
          globalHeld = next.occupancy.heldBytes;
          heldByRoom = new Map(next.heldByRoom);
          heldByRecording = new Map(next.roomHeld);
          watch = result.watch;
          return true;
        };
        const applyMoved = (result: ItemOutcome, item: BatchItemRow) => {
          if (!liveState) return;
          const bytes = Math.max(0, result.movedBytes);
          const roomId =
            liveState.recordings.get(item.recording_id)?.recording.roomId ??
            item.room_id;
          globalHeld = Math.max(0, globalHeld - bytes);
          const nextRoomHeld = Math.max(
            0,
            (heldByRoom.get(roomId) ?? 0) - bytes,
          );
          const nextRecordingHeld = Math.max(
            0,
            (heldByRecording.get(item.recording_id) ?? 0) - bytes,
          );
          heldByRoom.set(roomId, nextRoomHeld);
          heldByRecording.set(item.recording_id, nextRecordingHeld);
          liveState.heldByRoom.set(roomId, nextRoomHeld);
          liveState.roomHeld.set(item.recording_id, nextRecordingHeld);
          liveState.occupancy.heldBytes = Math.max(
            0,
            liveState.occupancy.heldBytes - bytes,
          );
          liveState.occupancy.completedBytes = Math.max(
            0,
            liveState.occupancy.completedBytes - bytes,
          );
          liveState.occupancy.pendingTrashBytes += bytes;
          liveState.occupancy.files = Math.max(
            0,
            liveState.occupancy.files - result.movedPaths.length,
          );
          const entry = liveState.recordings.get(item.recording_id);
          if (entry) {
            entry.heldBytes = Math.max(0, entry.heldBytes - bytes);
            for (const movedPath of result.movedPaths) entry.files.delete(movedPath);
          }
        };
        const stillOverLimits = () => {
          const globalLimit = this.repo.limit('global');
          if (globalLimit > 0 && globalHeld > globalLimit) return true;
          for (const [roomId, held] of heldByRoom) {
            const limit = this.repo.limit('room:' + roomId);
            if (limit > 0 && held > limit) return true;
          }
          return false;
        };
        // Business changes invalidate the cached occupancy snapshot. Our own
        // post-move recording:updated event carries unchanged occupancy fields
        // and is intentionally ignored.
        unsubscribe = this.services.events.on((event) => {
          if (dirty) return;
          if (event.type === 'recording:updated') {
            const before = liveState?.recordings.get(event.data.id)?.recording;
            if (!before || recordingStateChanged(before, event.data)) dirty = true;
            return;
          }
          if (event.type === 'upload:updated') {
            // Progress updates happen repeatedly while a transfer is running;
            // only terminal upload transitions can change local files.
            if (
              event.data.status !== 'queued' &&
              event.data.status !== 'running'
            )
              dirty = true;
            return;
          }
          if (
            event.type === 'recording:deleted' ||
            event.type === 'pipeline:updated' ||
            event.type === 'clip-queue:updated' ||
            event.type === 'export:updated'
          )
            dirty = true;
        });
        const stopUnstable = (rest: BatchItemRow[]) => {
          fatalReason = UNSTABLE_REASON;
          if (stale()) return;
          for (const item of rest)
            this.host.recordItemNotMoved(batchId, item, UNSTABLE_REASON);
        };
        if (!(await refreshLive())) {
          stopUnstable(items);
        } else {
          const remaining = [...items];
          const roomIds = batchRoomOrder(items);
          let sortedRemaining: BatchItemRow[] = [];
          let roomQueues = new Map<string, BatchItemRow[]>();
          const rebuildPriority = () => {
            sortedRemaining = sortBatchPriority(remaining, (recordingId) =>
              endedAt.get(recordingId),
            );
            roomQueues = new Map();
            for (const entry of sortedRemaining) {
              const queue = roomQueues.get(entry.room_id);
              if (queue) queue.push(entry);
              else roomQueues.set(entry.room_id, [entry]);
            }
          };
          const removeFromPriority = (recordingId: string) => {
            const sortedIndex = sortedRemaining.findIndex(
              (entry) => entry.recording_id === recordingId,
            );
            if (sortedIndex < 0) return;
            const [removed] = sortedRemaining.splice(sortedIndex, 1);
            if (!removed) return;
            const queue = roomQueues.get(removed.room_id);
            const queueIndex = queue?.findIndex(
              (entry) => entry.recording_id === recordingId,
            );
            if (queue && queueIndex !== undefined && queueIndex >= 0)
              queue.splice(queueIndex, 1);
          };
          rebuildPriority();
          while (remaining.length > 0) {
            if (stale()) {
              fatalReason = '应用正在重置，本轮清理已停止';
              break;
            }
            if (this.host.isDisposed()) {
              fatalReason = '自动清理已停止，本轮清理已停止';
              break;
            }
            if (this.host.isStopped(batchId)) {
              fatalReason = '自动清理已关闭，本轮清理已停止';
              break;
            }
            const policy = this.host.pauseState();
            if (!policy.enabled) {
              fatalReason = '自动清理已关闭，本轮清理已停止';
              break;
            }
            if (policy.paused) {
              fatalReason = '自动清理已暂停，本轮清理已停止';
              break;
            }
            // Re-check external file changes (including other directories) and
            // business events before every quota decision. Only parallel stat
            // calls are performed while directory signatures stay unchanged.
            if (
              dirty ||
              !watch ||
              !(await this.host.occupancy.watchFresh(watch))
            ) {
              if (!(await refreshLive())) {
                stopUnstable(remaining);
                break;
              }
              rebuildPriority();
            }
            // Recompute the quota from live occupancy on every step, reusing
            // the cached priority order instead of re-sorting remaining items.
            const nextId = firstNeededBatchId({
              items: sortedRemaining,
              roomIds,
              roomQueues,
              globalHeld,
              heldByRoom,
              heldByRecording,
              globalLimit: this.repo.limit('global'),
              roomLimit: (roomId) => this.repo.limit('room:' + roomId),
            });
            if (nextId === null) {
              const rest = remaining.splice(0);
              sortedRemaining = [];
              roomQueues = new Map();
              let recheck = false;
              for (let index = 0; index < rest.length; index += 1) {
                const item = rest[index]!;
                if (stale()) {
                  fatalReason = '应用正在重置，本轮清理已停止';
                  break;
                }
                if (this.host.isStopped(batchId)) {
                  fatalReason = '自动清理已关闭，本轮清理已停止';
                  break;
                }
                const previewFiles = parseJsonArray<BatchPreviewFile>(item.files);
                const evaluated = liveState?.recordings.get(item.recording_id);
                const missing = previewFiles.filter(
                  (file) => !evaluated?.files.has(file.path),
                );
                if (missing.length) {
                  const doneIso = this.host.iso();
                  for (const file of missing)
                    this.repo.markManifestMissing(
                      item.recording_id,
                      file.path,
                      doneIso,
                    );
                  if (!(await refreshLive())) {
                    stopUnstable([item, ...rest.slice(index + 1)]);
                    break;
                  }
                }
                if (!stale())
                  this.host.recordItemNotMoved(
                    batchId,
                    item,
                    missing.length
                      ? '视频文件已不在原位置，已记录为缺失'
                      : stillOverLimits()
                        ? '存在更早的录像优先满足清理需求，已保留'
                        : '占用已恢复至上限以内，已保留',
                  );
                if (missing.length) {
                  const tail = rest.slice(index + 1);
                  if (tail.length > 0) {
                    const tailSorted = sortBatchPriority(tail, (recordingId) =>
                      endedAt.get(recordingId),
                    );
                    const tailQueues = new Map<string, BatchItemRow[]>();
                    for (const entry of tailSorted) {
                      const queue = tailQueues.get(entry.room_id);
                      if (queue) queue.push(entry);
                      else tailQueues.set(entry.room_id, [entry]);
                    }
                    const tailNeeded = firstNeededBatchId({
                      items: tailSorted,
                      roomIds,
                      roomQueues: tailQueues,
                      globalHeld,
                      heldByRoom,
                      heldByRecording,
                      globalLimit: this.repo.limit('global'),
                      roomLimit: (roomId) => this.repo.limit('room:' + roomId),
                    });
                    if (tailNeeded !== null) {
                      // The consistency refresh changed occupancy enough that
                      // later previewed items are needed again.
                      remaining.push(...tail);
                      sortedRemaining = tailSorted;
                      roomQueues = tailQueues;
                      recheck = true;
                      break;
                    }
                  }
                }
              }
              if (!recheck) break;
              continue;
            }
            const nextIndex = remaining.findIndex(
              (entry) => entry.recording_id === nextId,
            );
            const item = nextIndex >= 0 ? remaining[nextIndex]! : undefined;
            if (!item) break;
            remaining.splice(nextIndex, 1);
            removeFromPriority(nextId);
            const result = await this.executeItem(batchId, item, stale);
            if (result.fatal) {
              fatalReason = result.reason ?? '自动清理已停止';
              if (result.pause && !stale()) {
                // Persist the pause so a restart or a later trigger cannot
                // resume moving files while an outcome is still unknown.
                this.host.setPaused(true, fatalReason);
              }
              break;
            }
            if (result.refresh || result.failed) {
              if (!(await refreshLive())) {
                stopUnstable(remaining);
                break;
              }
              rebuildPriority();
            } else if (result.movedPaths.length > 0) {
              if (watch) {
                const watchOk = await this.host.occupancy.applyWatchMoves(
                  watch,
                  result.movedPaths,
                );
                if (watchOk) applyMoved(result, item);
                else {
                  watch = null;
                  if (!(await refreshLive())) {
                    stopUnstable(remaining);
                    break;
                  }
                  rebuildPriority();
                }
              } else if (!(await refreshLive())) {
                stopUnstable(remaining);
                break;
              } else rebuildPriority();
            }
            // Any abnormal outcome already returned fatal and stopped the
            // round above, so no failure counter can let a later recording be
            // moved after something went wrong.
          }
        }
      }
    } catch (error) {
      fatalReason = error instanceof Error ? error.message : '自动清理执行异常';
    } finally {
      unsubscribe?.();
      this.host.clearStopped(batchId);
      if (!stale()) {
        this.repo.setBatchStatus(batchId, 'executing', 'completed', fatalReason, this.host.iso());
        const state = this.host.pauseState();
        if (fatalReason && state.enabled && !state.paused)
          this.host.setLastReason(fatalReason);
        this.host.emitUpdated(batchId);
        if (state.enabled && !state.paused && !fatalReason) {
          try {
            await this.host.replanAfterBatch();
          } catch {
            /* Next trigger will reconcile. */
          }
        }
      }
    }
  }

  /**
   * Everything that could have changed between the verification above and the
   * native move. Returns a reason when no file may be moved any more.
   */
  private finalGate(
    batchId: string,
    recordingId: string,
    isStale: () => boolean,
  ): string | null {
    if (isStale()) return '应用正在重置，本轮清理已停止';
    if (this.host.isDisposed()) return '自动清理已停止，本轮清理已停止';
    if (this.host.isStopped(batchId)) return '自动清理已关闭，本轮清理已停止';
    const policy = this.host.pauseState();
    if (!policy.enabled) return '自动清理已关闭，本轮清理已停止';
    if (policy.paused) return '自动清理已暂停，本轮清理已停止';
    const row = this.repo.getBatch(batchId);
    if (!row || row.status !== 'executing') return '批次已不再执行，本轮清理已停止';
    const trust = batchTrustProblem(
      this.repo.policyVersion(),
      row,
      this.host.batchItems(batchId),
    );
    if (trust) return trust;
    // A recording, upload, transcode, clip, export or archive task can start
    // after the verification above; the files must not be taken from it.
    const fresh = this.services.recordings.get(recordingId);
    if (!fresh) return '录像记录已不存在，已跳过';
    const safety = this.repo.loadSafetyForRecording(recordingId);
    const blocked = recordingSafetyReason(fresh, safety);
    if (blocked) return `${blocked}，已保留`;
    const manifest = this.services.recordingFiles.manifestEntries(recordingId);
    const structure = manifestStructureProblem(this.services, fresh, manifest);
    if (structure) return structure;
    return null;
  }

  private async executeItem(
    batchId: string,
    item: BatchItemRow,
    isStale: () => boolean,
  ): Promise<ItemOutcome> {
    const recording = this.services.recordings.get(item.recording_id);
    const previewFiles = parseJsonArray<BatchPreviewFile>(item.files);
    const totalFiles = previewFiles.length;
    const previewFileNames = previewFiles.map((file) => path.basename(file.path));
    const notMoved = (
      reason: string,
      fatal = false,
      failed = false,
      refresh = false,
      pause = false,
    ): ItemOutcome => {
      if (!isStale()) {
        this.host.recordResult({
          batchId,
          recordingId: item.recording_id,
          roomId: item.room_id,
          recordingTitle: item.title || recording?.streamTitle || null,
          roomName: item.room_name || recording?.roomName || null,
          fileNames: previewFileNames,
          status: 'not_moved',
          movedFiles: 0,
          totalFiles,
          movedBytes: 0,
          reason,
        });
      }
      return {
        fatal,
        failed,
        movedBytes: 0,
        movedPaths: [],
        reason,
        ...(refresh ? { refresh: true } : {}),
        ...(pause ? { pause: true } : {}),
      };
    };
    if (!recording) return notMoved('录像记录已不存在，已跳过');
    try {
      return await this.services.recordingFiles.exclusive(
        recording,
        false,
        async () => {
          const current = this.services.recordings.get(recording.id);
          if (!current) return notMoved('录像记录已不存在，已跳过');
          if (current.state !== 'completed' || !current.endedAt)
            return notMoved('录像当前不可自动移走，已保留');
          const safety = this.repo.loadSafetyForRecording(current.id);
          const blocked = recordingSafetyReason(current, safety);
          if (blocked) {
            if (blocked === '录像受保护') return notMoved('录像已受保护，已保留');
            if (blocked === '录像已移入回收站或部分移入')
              return notMoved('录像已经移入回收站或部分移入，已保留');
            if (
              blocked.includes('任务') ||
              blocked.includes('导出') ||
              blocked.includes('处理')
            )
              return notMoved('录像正在被任务使用，已保留');
            return notMoved(`${blocked}，已保留`);
          }
          const manifest = this.services.recordingFiles.manifestEntries(current.id);
          const structure = manifestStructureProblem(this.services, current, manifest);
          if (structure) {
            if (
              current.filePath &&
              this.services.recordingFiles.isActive(current.id, current.filePath)
            )
              return notMoved('录像正在被录制或导出使用，已保留');
            if (
              current.filePath &&
              this.services.recordingFiles.occupied(current.id, current.filePath, false)
            )
              return notMoved('文件由其他录像占用，已保留');
            return notMoved(structure);
          }
          const pending = await pendingFilesProblem(this.services, current, [
            current.filePath,
            ...presentManifest(manifest).map((file) => file.path),
          ]);
          if (pending) return notMoved(pending);
          const verified = await verifyExecutionFiles(
            this.services,
            current,
            manifest,
            previewFiles,
            (missingPath) =>
              this.repo.markManifestMissing(current.id, missingPath, this.host.iso()),
          );
          if (!verified.ok) {
            return notMoved(
              verified.reason,
              verified.fatal ?? false,
              verified.failed ?? false,
              verified.refresh ?? false,
            );
          }
          const movable = verified.movable;
          if (isStale()) return notMoved('应用正在重置，本轮清理已停止', true);
          const policy = this.host.pauseState();
          if (!policy.enabled)
            return notMoved('自动清理已关闭，本轮清理已停止', true);
          if (policy.paused) return notMoved('自动清理已暂停，已保留', true);
          const opIds = new Map<string, string>();
          const iso = this.host.iso();
          // The operation log must be durable before anything is moved: when it
          // cannot be written, nothing may be moved at all.
          try {
            this.repo.transaction(() => {
              for (const { file } of movable) {
                const opId = randomUUID();
                opIds.set(file.path, opId);
                this.repo.insertTrashOp(
                  opId,
                  batchId,
                  current.id,
                  file.path,
                  file.fingerprint!,
                  file.size_bytes,
                  iso,
                );
              }
            });
          } catch {
            return notMoved('无法写入移动操作记录，文件已保留', true);
          }
          // Last gate before the native helper is invoked. Everything checked
          // above ran before the operation log was written, so the policy, the
          // batch, the application and every task that could be using these
          // files are re-checked here.
          const stopReason = this.finalGate(batchId, current.id, isStale);
          if (stopReason) {
            const abortedIso = this.host.iso();
            this.repo.transaction(() => {
              for (const opId of opIds.values())
                this.repo.updateTrashOp(opId, 'not_attempted', stopReason, abortedIso);
            });
            return notMoved(stopReason, true);
          }
          const results = await this.host.native().move(
            movable.map((entry) => entry.request),
          );
          // A reset that started while the native move was in flight clears
          // the database; stale continuations must not write results back.
          if (isStale()) return notMoved('应用正在重置，本轮清理已停止', true);
          const byPath = new Map(results.map((result) => [result.path, result]));
          const movedPaths: string[] = [];
          let movedBytes = 0;
          let failedCount = 0;
          let missingCount = 0;
          let uncertainCount = 0;
          let notAttemptedCount = 0;
          let notAttemptedReason: string | undefined;
          let unsupportedReason: string | undefined;
          let uncertainReason: string | undefined;
          const doneIso = this.host.iso();
          // Manifest state, the per-file operation log and the recording result
          // must never disagree after a crash.
          try {
            this.repo.transaction(() => {
              for (const { file } of movable) {
                const result: TrashMoveResult = byPath.get(file.path) ?? {
                  path: file.path,
                  status: 'unconfirmed',
                  reason: '回收站结果缺失',
                };
                const opId = opIds.get(file.path)!;
                if (result.status === 'moved') {
                  this.repo.markManifestTrashed(current.id, file.path, doneIso);
                  this.repo.updateTrashOp(opId, 'moved', null, doneIso);
                  movedPaths.push(file.path);
                  movedBytes += file.size_bytes;
                  continue;
                }
                if (result.status === 'not_attempted') {
                  // The helper deliberately never touched this file. It stays
                  // exactly as it was and must never be recorded as moved,
                  // missing or failed.
                  notAttemptedCount += 1;
                  notAttemptedReason = result.reason ?? '未执行';
                  this.repo.updateTrashOp(
                    opId,
                    'not_attempted',
                    notAttemptedReason,
                    doneIso,
                  );
                  continue;
                }
                failedCount += 1;
                const status =
                  result.status === 'missing'
                    ? 'missing'
                    : result.status === 'failed' || result.status === 'unsupported'
                      ? result.status
                      : 'unconfirmed';
                if (result.status === 'missing') {
                  this.repo.markManifestMissing(current.id, file.path, doneIso);
                  missingCount += 1;
                }
                this.repo.updateTrashOp(opId, status, result.reason ?? null, doneIso);
                if (
                  result.status === 'unsupported' ||
                  (result.status === 'failed' &&
                    /permission|denied|权限|access|volume|disk|not supported/i.test(
                      result.reason ?? '',
                    ))
                ) {
                  unsupportedReason = result.reason ?? '当前磁盘不支持系统回收站';
                } else if (result.status !== 'failed') {
                  // unconfirmed / missing / anything unknown: the file may or
                  // may not have been moved, so this recording must not be
                  // retried and no other file may be moved in this batch.
                  uncertainCount += 1;
                  uncertainReason = result.reason ?? '回收站结果不确定';
                }
              }
            });
          } catch {
            // Files may already be gone while their outcome cannot be written.
            // The pending operation log stays the only record, nothing is
            // retried and automatic cleanup stays paused until reviewed.
            if (!isStale())
              this.host.setPaused(true, '移动结果写入失败，已暂停自动清理等待核对');
            return {
              fatal: true,
              failed: false,
              movedBytes: 0,
              movedPaths: [],
              reason: '移动结果写入数据库失败，已暂停自动清理等待核对',
              pause: true,
            };
          }
          if (movedPaths.length > 0) {
            const complete = movedPaths.length === totalFiles;
            const status = complete ? 'complete' : 'partial';
            this.repo.transaction(() => {
              this.repo.insertRecordingTrash(
                current.id,
                status,
                item.hit_scope,
                movedPaths,
                doneIso,
              );
              this.host.recordResult({
                batchId,
                recordingId: current.id,
                roomId: current.roomId,
                recordingTitle: current.streamTitle || item.title || null,
                roomName: item.room_name || current.roomName || null,
                fileNames: movedPaths.map((filePath) => path.basename(filePath)),
                status: complete ? 'trashed' : 'partial',
                movedFiles: movedPaths.length,
                totalFiles,
                movedBytes,
                reason: complete
                  ? '视频已移入系统回收站，磁盘空间需清空回收站后释放'
                  : failedCount > 0
                    ? '部分视频已移入系统回收站，其余文件保留在原位置'
                    : '视频已移入系统回收站，磁盘空间需清空回收站后释放',
              });
            });
            const updated = this.services.recordings.get(current.id);
            if (updated)
              this.services.events.emit({ type: 'recording:updated', data: updated });
            // A partially moved group is never continued: the remaining files
            // of this recording and every later recording stay untouched.
            return {
              fatal: !complete || uncertainCount > 0 || Boolean(unsupportedReason),
              failed: failedCount > 0,
              movedBytes,
              movedPaths,
              ...(missingCount > 0 ? { refresh: true } : {}),
              ...(uncertainCount > 0
                ? { pause: true, reason: UNCERTAIN_REASON + '：' + (uncertainReason ?? '') }
                : unsupportedReason
                  ? { pause: true, reason: unsupportedReason }
                  : !complete
                    ? {
                        pause: true,
                        reason:
                          '录像仅部分移入回收站，已停止本轮清理并暂停自动清理，剩余文件保留等待核对',
                      }
                    : {}),
            };
          }
          return notMoved(
            uncertainCount > 0
              ? UNCERTAIN_REASON + '：' + (uncertainReason ?? '')
              : unsupportedReason ??
                notAttemptedReason ??
                movable
                  .map(({ file }) => byPath.get(file.path)?.reason)
                  .find(Boolean) ??
                '未能移入系统回收站，文件已保留',
            // Any abnormal outcome stops the batch: no later recording may be
            // moved after a failure, a missing file, an uncertain result, an
            // offline device or a file the helper refused to touch.
            uncertainCount > 0 ||
              Boolean(unsupportedReason) ||
              missingCount > 0 ||
              notAttemptedCount > 0 ||
              failedCount > 0,
            true,
            missingCount > 0,
            uncertainCount > 0 || Boolean(unsupportedReason),
          );
        },
      );
    } catch (error) {
      const reason =
        error instanceof AppError ? error.message : '录像正在操作或无法核对，已跳过';
      return notMoved(reason);
    }
  }
}
