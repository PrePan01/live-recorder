import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Services } from '../../core/services.js';
import type { NativeTrash } from '../native-trash.js';
import { AppError } from '../../types/error.js';
import type { PlanResult } from './storage-cleanup-plan.js';
import type { StorageCleanupRepo } from './storage-cleanup.repo.js';
import {
  TRASH_BATCH_COUNTDOWN_MS,
  VISIBILITY_LEASE_MS,
  parseJsonArray,
  type BatchItemRow,
  type BatchPreviewFile,
  type BatchRow,
  type BatchView,
  type ResultInput,
} from './storage-cleanup-types.js';

export interface BatchHost {
  services: Services;
  repo: StorageCleanupRepo;
  iso(): string;
  clockNow(): number;
  emitUpdated(batchId?: string | null): void;
  pauseState(): { paused: boolean; reason: string | null; enabled: boolean };
  setPaused(paused: boolean, reason: string | null): void;
  setLastReason(reason: string | null): void;
  getNative(): NativeTrash;
  onExecute(batchId: string): void;
  isResetting(): boolean;
  isDisposed(): boolean;
}

/**
 * A batch may only ever run when it carries the policy version it was planned
 * under and a trusted per-file snapshot. Rows written before those existed
 * (policy_version NULL, or items without a verified fingerprint) are historical
 * data and must be re-planned instead of executed.
 */
export function batchTrustProblem(
  policyVersion: number,
  row: BatchRow,
  items: BatchItemRow[],
): string | null {
  if (row.policy_version === null || row.policy_version === undefined)
    return '历史批次缺少可信策略版本，已失效并重新核对';
  if (row.policy_version !== policyVersion)
    return '存储策略已更新，批次已失效';
  for (const item of items) {
    const files = parseJsonArray<BatchPreviewFile>(item.files);
    if (!files.length) return '批次缺少可信文件快照，已失效并重新核对';
    for (const file of files) {
      if (
        !file ||
        typeof file.path !== 'string' ||
        !file.path ||
        typeof file.fingerprint !== 'string' ||
        !file.fingerprint ||
        typeof file.sizeBytes !== 'number' ||
        !Number.isSafeInteger(file.sizeBytes)
      )
        return '批次缺少可信文件快照，已失效并重新核对';
    }
  }
  return null;
}

export class StorageBatchController {
  constructor(private readonly host: BatchHost) {}

  private get services() {
    return this.host.services;
  }

  private get repo() {
    return this.host.repo;
  }

  private get iso() {
    return this.host.iso();
  }

  activeBatch(): BatchRow | undefined {
    return this.repo.activeBatch();
  }

  /**
   * A batch is only valid for the policy it was planned under and only when it
   * carries a trusted file snapshot. Anything else expires it, so an outdated
   * or historical countdown can never start moving files.
   */
  trustProblem(row: BatchRow): string | null {
    return batchTrustProblem(
      this.repo.policyVersion(),
      row,
      this.batchItems(row.id),
    );
  }

  policyStale(row: BatchRow): boolean {
    return this.trustProblem(row) !== null;
  }

  private expireStale(row: BatchRow): null {
    this.repo.setBatchStatus(
      row.id,
      row.status,
      "cancelled",
      this.trustProblem(row) ?? "存储策略已更新，批次已失效",
      this.iso,
    );
    this.host.emitUpdated(row.id);
    return null;
  }

  batchItems(batchId: string): BatchItemRow[] {
    return this.repo.batchItems(batchId);
  }

  toBatchView(row: BatchRow): BatchView {
    const items = this.batchItems(row.id).map((item) => {
      const files = parseJsonArray<{
        path: string;
        role?: string;
        sizeBytes?: number;
        createdAt?: string | null;
      }>(item.files).map((file) => ({
        path: file.path,
        role: file.role ?? 'primary',
        sizeBytes: Number(file.sizeBytes ?? 0),
        createdAt: file.createdAt ?? null,
      }));
      return {
        recordingId: item.recording_id,
        roomId: item.room_id,
        roomName: item.room_name,
        title: item.title,
        hitScope: item.hit_scope,
        sizeBytes: item.size_bytes,
        primaryPath: item.primary_path,
        fileCreatedAt: item.primary_created_at,
        startedAt: item.started_at,
        files,
      };
    });
    return {
      id: row.id,
      status: row.status,
      createdAt: row.created_at,
      revision: row.revision,
      remainingMs: Math.max(0, row.remaining_ms),
      totalFiles: items.reduce((sum, item) => sum + item.files.length, 0),
      totalBytes: items.reduce((sum, item) => sum + item.sizeBytes, 0),
      items,
      reason: row.reason,
    };
  }

  batchView(): BatchView | null {
    const row = this.activeBatch();
    return row ? this.toBatchView(row) : null;
  }

  async createBatchFromPlan(plan: PlanResult): Promise<BatchView | null> {
    if (!plan.selected.length) return null;
    if (this.services.resetting || this.host.isResetting()) return null;
    const state = this.host.pauseState();
    if (!state.enabled || state.paused) return null;
    const availability = await this.host.getNative().availability();
    if (!availability.available) {
      const reason = availability.reason ?? '本机回收站助手不可用';
      this.host.setLastReason(reason);
      this.recordResult({
        batchId: null,
        recordingId: null,
        roomId: null,
        recordingTitle: null,
        roomName: null,
        fileNames: [],
        status: 'not_moved',
        movedFiles: 0,
        totalFiles: 0,
        movedBytes: 0,
        reason,
      });
      this.host.emitUpdated();
      return null;
    }
    const existing = this.activeBatch();
    if (existing) return this.toBatchView(existing);
    const id = randomUUID();
    const now = this.iso;
    this.repo.createBatchWithItems(
      id,
      now,
      TRASH_BATCH_COUNTDOWN_MS,
      plan.selected.map((item, index) => {
        const primary = item.files.find((file) => file.role === 'primary') ?? item.files[0]!;
        return {
          recordingId: item.recording.id,
          position: index,
          roomId: item.recording.roomId,
          roomName: item.roomName,
          title: item.recording.streamTitle,
          startedAt: item.recording.startedAt,
          primaryPath: primary.path,
          primaryCreatedAt: primary.createdAt,
          hitScope: item.hitScope,
          sizeBytes: item.sizeBytes,
          files: JSON.stringify(
            item.files.map((file) => ({
              path: file.path,
              role: file.role,
              sizeBytes: file.sizeBytes,
              fingerprint: file.fingerprint,
              createdAt: file.createdAt,
              volumeRoot: file.volumeRoot,
              volumeId: file.volumeId,
            })),
          ),
        };
      }),
    );
    this.host.emitUpdated(id);
    return this.batchView();
  }

  recordResult(input: ResultInput): void {
    this.repo.insertResult(input, this.iso);
  }

  recordItemNotMoved(batchId: string, item: BatchItemRow, reason: string): void {
    const previewFiles = parseJsonArray<{ path: string }>(item.files);
    const recording = this.services.recordings.get(item.recording_id);
    this.recordResult({
      batchId,
      recordingId: item.recording_id,
      roomId: item.room_id,
      recordingTitle: item.title || recording?.streamTitle || null,
      roomName: item.room_name || recording?.roomName || null,
      fileNames: previewFiles.map((file) => path.basename(file.path)),
      status: 'not_moved',
      movedFiles: 0,
      totalFiles: previewFiles.length,
      movedBytes: 0,
      reason,
    });
  }

  cancelPendingBatches(
    predicate?: (items: BatchItemRow[]) => boolean,
    reason = '存储策略已更新，批次已取消',
  ): void {
    if (this.services.resetting || this.host.isResetting()) return;
    for (const batch of this.repo.pendingBatches()) {
      if (predicate && !predicate(this.batchItems(batch.id))) continue;
      this.repo.setBatchStatus(batch.id, 'pending', 'cancelled', reason, this.iso);
    }
  }

  tick(batchId: string, revision?: number) {
    const view = (row: BatchRow) => row.revision === revision
      ? { id: row.id, status: row.status, remainingMs: row.remaining_ms, revision }
      : this.toBatchView(row);
    if (this.services.resetting || this.host.isResetting() || this.host.isDisposed()) return null;
    const row = this.repo.getBatch(batchId);
    if (!row) return null;
    if (row.status === 'executing') return view(row);
    if (row.status !== 'pending') return null;
    if (row.policy_version !== this.repo.policyVersion() ||
        (revision !== row.revision && this.policyStale(row))) return this.expireStale(row);
    if (this.host.pauseState().paused) return null;
    if (!this.host.pauseState().enabled) {
      this.repo.setBatchStatus(batchId, 'pending', 'cancelled', '自动清理已关闭', this.iso);
      this.host.emitUpdated(batchId);
      return null;
    }
    const now = this.host.clockNow();
    let remaining = row.remaining_ms;
    if (row.last_seen_at !== null) {
      const elapsed = now - row.last_seen_at;
      if (elapsed > VISIBILITY_LEASE_MS) {
        // Hidden/inactive gaps keep the remaining time frozen.
      } else if (elapsed > 0) {
        remaining = Math.max(0, remaining - elapsed);
      }
    }
    this.repo.updateBatchCountdown(batchId, remaining, now, this.iso);
    if (remaining <= 0) {
      // A compact heartbeat is never authorization to execute an unverified batch.
      if (this.policyStale(row)) return this.expireStale(row);
      const items = this.batchItems(batchId);
      if (!items.length) {
        this.repo.setBatchStatus(
          batchId,
          'pending',
          'dismissed',
          '批次中没有需要移走的录像',
          this.iso,
        );
      } else if (this.repo.setBatchStatus(batchId, 'pending', 'executing', null, this.iso)) {
        this.host.onExecute(batchId);
      }
    }
    const updated = this.repo.getBatch(batchId)!;
    if (updated.status !== 'pending' || remaining <= 0) this.host.emitUpdated(batchId);
    return updated.status === 'pending' || updated.status === 'executing'
      ? view(updated)
      : null;
  }

  pauseCountdown(batchId: string): BatchView | null {
    if (this.services.resetting || this.host.isResetting()) return null;
    const row = this.repo.getBatch(batchId);
    if (!row) return null;
    if (row.status === 'executing') return this.toBatchView(row);
    if (row.status !== 'pending') return null;
    this.repo.pauseBatchCountdown(batchId, this.iso);
    const updated = this.repo.getBatch(batchId)!;
    return this.toBatchView(updated);
  }

  executeBatchNow(batchId: string): BatchView | null {
    if (this.services.resetting || this.host.isResetting())
      throw new AppError('DIAGNOSTIC_CONFLICT', '正在重置应用，请稍后重试');
    if (this.host.isDisposed()) return null;
    const row = this.repo.getBatch(batchId);
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', '待处理批次不存在');
    if (row.status === 'executing') return this.toBatchView(row);
    if (this.host.pauseState().paused) return null;
    if (!this.host.pauseState().enabled) {
      this.cancelPendingBatches(undefined, '自动清理已关闭');
      this.host.emitUpdated(batchId);
      throw new AppError('CONFIG_INVALID', '请先启用自动清理后再执行。');
    }
    if (row.status !== 'pending')
      throw new AppError('CONFIG_INVALID', '本次清理已经结束，无法立即执行。');
    if (this.policyStale(row)) return this.expireStale(row);
    const items = this.batchItems(batchId);
    if (!items.length) {
      this.repo.setBatchStatus(
        batchId,
        'pending',
        'dismissed',
        '批次中没有需要移走的录像',
        this.iso,
      );
      this.host.emitUpdated(batchId);
      return null;
    }
    if (this.repo.setBatchStatus(batchId, 'pending', 'executing', null, this.iso)) {
      this.host.onExecute(batchId);
    }
    this.host.emitUpdated(batchId);
    const updated = this.repo.getBatch(batchId)!;
    return updated.status === 'executing' ? this.toBatchView(updated) : null;
  }

  removeBatchItem(batchId: string, recordingId: string): BatchView | null {
    if (this.services.resetting || this.host.isResetting())
      throw new AppError('DIAGNOSTIC_CONFLICT', '正在重置应用，请稍后重试');
    const row = this.repo.getBatch(batchId);
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', '待处理批次不存在');
    if (row.status !== 'pending')
      throw new AppError('CONFIG_INVALID', '批次已经开始执行，无法取消其中录像。');
    const item = this.repo.batchItem(batchId, recordingId);
    if (!item) return this.toBatchView(row);
    this.repo.transaction(() => {
      this.repo.insertProtected(recordingId, this.iso);
      this.repo.deleteBatchItem(batchId, recordingId);
      if (this.repo.countBatchItems(batchId) === 0) {
        this.repo.setBatchStatus(
          batchId,
          'pending',
          'dismissed',
          '本批录像均已移除，未暂停自动清理',
          this.iso,
        );
      }
    });
    this.host.emitUpdated(batchId);
    return this.toBatchView(this.repo.getBatch(batchId)!);
  }

  cancelBatch(batchId: string): void {
    this.cancelPendingCore(batchId);
  }

  batchCancel(batchId: string): { batch: BatchView | null } {
    const updated = this.cancelPendingCore(batchId);
    return {
      batch: updated.status === 'cancelled' ? null : this.toBatchView(updated),
    };
  }

  private cancelPendingCore(batchId: string): BatchRow {
    if (this.services.resetting || this.host.isResetting())
      throw new AppError('DIAGNOSTIC_CONFLICT', '正在重置应用，请稍后重试');
    const row = this.repo.getBatch(batchId);
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', '待处理批次不存在');
    if (row.status !== 'pending')
      throw new AppError('CONFIG_INVALID', '开始移动后不能取消，只能查看或等待完成。');
    this.host.setPaused(true, '用户取消并暂停自动清理');
    this.repo.setBatchStatus(
      batchId,
      'pending',
      'cancelled',
      '用户取消并暂停自动清理',
      this.iso,
    );
    this.host.emitUpdated(batchId);
    return this.repo.getBatch(batchId)!;
  }
}
