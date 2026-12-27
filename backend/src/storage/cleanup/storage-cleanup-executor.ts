import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Services } from '../../core/services.js';
import type { Recording } from '../../types/index.js';
import { AppError } from '../../types/error.js';
import { moveAuthorized, type NativeTrash } from '../native-trash.js';
import {
  manifestStructureProblem,
  pendingFilesProblem,
  presentManifest,
  recordingSafetyReason,
  verifyExecutionFiles,
} from '../recording-file-guard.js';
import { StorageQuotaProof } from './storage-quota-proof.js';
import { commitTrashMove, UNCERTAIN_REASON } from './storage-move-result.js';
import { batchTrustProblem } from './storage-cleanup-batch.js';
import {
  batchRoomOrder,
  firstNeededBatchId,
  sortBatchPriority,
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
  type ManifestRow,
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
  stopReason(batchId: string): string | null;
  isDisposed(): boolean;
  epoch(): number;
  isResetting(): boolean;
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
  committedRevision?: string;
}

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
    let fatalReason: string | null = null;
    let dirty = false;
    let unsubscribe: (() => void) | undefined;
    let liveState: OccupancyState | undefined;
    let revision = '';
    let proof: StorageQuotaProof;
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
            return false;
          }
          const next = result.state;
          liveState = next;
          for (const [recordingId, entry] of next.recordings)
            endedAt.set(recordingId, entry.recording.endedAt ?? null);
          globalHeld = next.occupancy.heldBytes;
          heldByRoom = new Map(next.heldByRoom);
          heldByRecording = new Map(next.roomHeld);
          revision = result.watch.stateDigest;
          proof = new StorageQuotaProof(next);
          return true;
        };
        const applyMoved = (result: ItemOutcome, item: BatchItemRow) => {
          if (!liveState) return;
          proof.remove(result.movedPaths);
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
          if (event.type === 'pipeline:updated' && ['running', 'queued'].includes(event.data.run?.status)) return;
          if (event.type === 'export:updated' && ['running', 'queued'].includes(event.data.status)) return;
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
          const remaining = new Map(items.map(item => [item.recording_id, item]));
          const roomIds = batchRoomOrder(items);
          const sorted = new Map<string, BatchItemRow>();
          const queues = new Map<string, Map<string, BatchItemRow>>();
          const rebuildPriority = () => {
            sorted.clear();
            queues.clear();
            for (const item of sortBatchPriority([...remaining.values()], id => endedAt.get(id))) {
              sorted.set(item.recording_id, item);
              let queue = queues.get(item.room_id);
              if (!queue) queues.set(item.room_id, queue = new Map());
              queue.set(item.recording_id, item);
            }
          };
          rebuildPriority();
          const globalLimit = this.repo.limit('global');
          const limits = new Map(roomIds.map(id => [id, this.repo.limit('room:' + id)]));
          const roomLimit = (id: string) => limits.get(id) ?? 0;
          while (remaining.size > 0) {
            if (stale()) {
              fatalReason = '应用正在重置，本轮清理已停止';
              break;
            }
            if (this.host.isDisposed()) {
              fatalReason = '自动清理已停止，本轮清理已停止';
              break;
            }
            const stop = this.host.stopReason(batchId);
            if (stop) {
              fatalReason = stop + '，本轮清理已停止';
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
            if (dirty || revision !== this.repo.stateDigest()) {
              if (!(await refreshLive())) {
                stopUnstable([...remaining.values()]);
                break;
              }
              rebuildPriority();
            }
            const nextId = firstNeededBatchId({
              items: sorted, roomIds, roomQueues: queues, globalHeld, heldByRoom,
              heldByRecording, globalLimit, roomLimit,
            });
            if (nextId === null) {
              const over = stillOverLimits();
              for (const item of remaining.values()) {
                const evaluated = liveState?.recordings.get(item.recording_id);
                const missing = parseJsonArray<BatchPreviewFile>(item.files)
                  .filter(file => evaluated?.manifest.some(row => row.path === file.path &&
                    row.state === 'present') && !evaluated.files.has(file.path));
                for (const file of missing)
                  this.repo.markManifestMissing(item.recording_id, file.path, this.host.iso());
                this.host.recordItemNotMoved(batchId, item, missing.length
                  ? '视频文件已不在原位置，已记录为缺失'
                  : over ? '存在更早的录像优先满足清理需求，已保留' : '占用已恢复至上限以内，已保留');
              }
              break;
            }
            const item = remaining.get(nextId)!;
            remaining.delete(nextId);
            sorted.delete(nextId);
            queues.get(item.room_id)?.delete(nextId);
            const limit = roomLimit(item.room_id);
            const local = limit > 0 && (heldByRoom.get(item.room_id) ?? 0) > limit;
            const result = await this.executeItem(batchId, item, stale, row!.revision,
              group => proof.select(group, local ? item.room_id : null, local ? limit : globalLimit, revision),
              () => dirty || this.repo.stateDigest() !== revision);
            if (result.fatal) {
              fatalReason = result.reason ?? '自动清理已停止';
              if (result.pause && !stale()) {
                // Persist the pause so a restart or a later trigger cannot
                // resume moving files while an outcome is still unknown.
                this.host.setPaused(true, fatalReason);
              }
              break;
            }
            if (result.refresh || result.failed || dirty) {
              if (!(await refreshLive())) {
                stopUnstable([...remaining.values()]);
                break;
              }
              rebuildPriority();
            } else if (result.movedPaths.length > 0) {
              applyMoved(result, item);
              revision = result.committedRevision!;
            }
          }
        }
      }
    } catch (error) {
      fatalReason = error instanceof Error ? error.message : '自动清理执行异常';
    } finally {
      unsubscribe?.();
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
    batchRevision: number,
    isStale: () => boolean,
    target?: ManifestRow,
  ): string | null {
    if (isStale()) return '应用正在重置，本轮清理已停止';
    if (this.host.isDisposed()) return '自动清理已停止，本轮清理已停止';
    const stop = this.host.stopReason(batchId);
    if (stop) return stop + '，本轮清理已停止';
    const policy = this.host.pauseState();
    if (!policy.enabled) return '自动清理已关闭，本轮清理已停止';
    if (policy.paused) return '自动清理已暂停，本轮清理已停止';
    const row = this.repo.getBatch(batchId);
    if (!row || row.status !== 'executing') return '批次已不再执行，本轮清理已停止';
    if (row.revision !== batchRevision || row.policy_version !== this.repo.policyVersion())
      return '批次或策略已变化，本轮清理已停止';
    // A recording, upload, transcode, clip, export or archive task can start
    // after the verification above; the files must not be taken from it.
    const fresh = this.services.recordings.get(recordingId);
    if (!fresh) return '录像记录已不存在，已跳过';
    const safety = this.repo.loadSafetyForRecording(recordingId);
    const blocked = recordingSafetyReason(fresh, safety);
    if (blocked) return `${blocked}，已保留`;
    // Preflight the whole group. For subsequent permits the revision check
    // covers manifest changes, but live file ownership can change independently.
    const owner = this.services.recordingFiles;
    const manifest = target ? [target] : owner.manifestEntries(recordingId);
    for (const file of manifest) {
      if (file.state !== 'present' || file.path === fresh.filePath) continue;
      if (owner.isActive(recordingId, file.path) || owner.occupied(recordingId, file.path, false))
        return '文件正在被录制或其他录像使用，已保留';
    }
    return manifestStructureProblem(this.services, fresh, manifest);
  }

  private async executeItem(
    batchId: string,
    item: BatchItemRow,
    isStale: () => boolean,
    batchRevision: number,
    selectProof: (group: ManifestRow[]) => OccupancyWatch | null,
    invalidated: () => boolean,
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
    let submitted = false;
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
          const native = this.host.native();
          const dispatch = native.prepareMove ? await native.prepareMove() : native.move.bind(native);
          if (isStale() || this.host.isDisposed()) return notMoved('本轮清理已停止', true);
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
          const group = movable.map(entry => entry.file);
          const proof = selectProof(group);
          const fresh = proof && await this.host.occupancy.watchFresh(proof);
          // No await between the last policy/ownership check and spawn.
          const stopReason = this.finalGate(batchId, current.id, batchRevision, isStale) ??
            (!fresh || invalidated() ? '占用已恢复至上限以内或无法确认仍超限，已保留' : null);
          if (stopReason || !proof) {
            const reason = stopReason ?? UNSTABLE_REASON;
            const abortedIso = this.host.iso();
            this.repo.transaction(() => {
              for (const opId of opIds.values())
                this.repo.updateTrashOp(opId, 'not_attempted', reason, abortedIso);
            });
            return notMoved(reason, true);
          }
          submitted = true;
          let denied: string | null = null;
          const results = await moveAuthorized(
            dispatch,
            movable.map(entry => entry.request),
            [...proof.files].filter(([file]) => !opIds.has(file))
              .map(([path, file]) => ({ path, fingerprint: file.fingerprint })),
            (index) => {
              denied = this.finalGate(batchId, current.id, batchRevision, isStale,
                index === 0 ? undefined : group[index]) ??
                (invalidated() ? UNSTABLE_REASON : null);
              return !denied;
            },
          );
          // A reset that started while the native move was in flight clears
          // the database; stale continuations must not write results back.
          if (isStale()) return notMoved('应用正在重置，本轮清理已停止', true);
          const refresh = invalidated();
          const outcome = commitTrashMove(this.host, item, current, group, opIds, results);
          if (outcome.movedPaths.length) {
            const updated = this.services.recordings.get(current.id);
            if (updated) this.services.events.emit({ type: 'recording:updated', data: updated });
          }
          return { ...outcome, refresh, reason: denied ?? outcome.reason };
        },
      );
    } catch (error) {
      if (submitted) {
        // The precommitted journal survives even if the entire result transaction rolled back.
        return { fatal: true, pause: true, reason: UNCERTAIN_REASON, failed: true, movedBytes: 0, movedPaths: [] };
      }
      const reason =
        error instanceof AppError ? error.message : '录像正在操作或无法核对，已跳过';
      return notMoved(reason, !(error instanceof AppError));
    }
  }
}
