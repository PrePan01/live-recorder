import { archiveStorageHistory } from "./storage-history.js";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type { Services } from "../../core/services.js";
import type { NativeTrash } from "../native-trash.js";
import { PackagedNativeTrash } from "../native-trash.js";
import { AppError } from "../../types/error.js";
import { StorageCleanupRepo } from "./storage-cleanup.repo.js";
import {
  StorageOccupancyService,
  type OccupancyState,
} from "./storage-occupancy.js";
import {
  planStorageSelection,
  type PlanOverrides,
  type PlanResult,
} from "./storage-cleanup-plan.js";
import { StorageBatchController } from "./storage-cleanup-batch.js";
import { StorageCleanupExecutor } from "./storage-cleanup-executor.js";
import {
  CONFIRMATION_TTL_MS,
  MAX_RECENT_RESULTS,
  TRASH_BATCH_COUNTDOWN_MS,
  parseJsonArray,
  type BatchItemRow,
  type BatchItemView,
  type BatchView,
  type BlockedReason,
  type LimitChangeResult,
  type ResultInput,
  type StorageFileView,
  type StorageOccupancy,
  type StorageResultView,
  type StorageSnapshot,
} from "./storage-cleanup-types.js";

export { TRASH_BATCH_COUNTDOWN_MS };
export type {
  BatchItemView,
  BatchView,
  BlockedReason,
  LimitChangeResult,
  StorageFileView,
  StorageOccupancy,
  StorageResultView,
  StorageSnapshot,
};

/**
 * Storage cleanup facade: owns lifecycle, event triggers and scheduling.
 * Occupancy, planning, countdown batches and execution live in dedicated
 * modules; shared file safety checks live in recording-file-guard.
 */
export class StorageCleanup {
  private native: NativeTrash;
  private chain: Promise<unknown> = Promise.resolve();
  private activeExecutions = 0;
  private activeOperations = 0;
  private epoch = 0;
  private resetting = false;
  // A stop revokes every live execution synchronously, including any that
  // start ahead of the queued policy write. Resume never revives those ids.
  private executions = new Map<string, string | null>();
  private pendingStops = new Set<{ reason: string }>();
  private unsubscribers: Array<() => void> = [];
  private disposed = false;
  private booted = false;
  private lastReason: string | null = null;
  private pauseWriteFailed = false;
  private backgroundRunning = false;
  private backgroundDirty = false;
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private readonly repo: StorageCleanupRepo;
  private readonly occupancyService: StorageOccupancyService;
  private readonly batchController: StorageBatchController;
  private readonly executor: StorageCleanupExecutor;

  constructor(
    private readonly services: Services,
    options: { native?: NativeTrash } = {},
  ) {
    this.native = options.native ?? new PackagedNativeTrash();
    this.repo = new StorageCleanupRepo(services.db);
    this.occupancyService = new StorageOccupancyService(services, this.repo);
    this.batchController = new StorageBatchController({
      services: this.services,
      repo: this.repo,
      iso: () => this.iso(),
      clockNow: () => this.services.clock.now(),
      emitUpdated: (batchId) => this.emitUpdated(batchId ?? null),
      pauseState: () => this.pauseState(),
      setPaused: (paused, reason) => this.setPaused(paused, reason),
      setLastReason: (reason) => {
        this.lastReason = reason;
      },
      getNative: () => this.native,
      isResetting: () => this.isResetting(),
      isDisposed: () => this.disposed,
      onExecute: (batchId) => {
        this.activeExecutions += 1;
        this.executions.set(batchId, this.pendingStops.values().next().value?.reason ?? null);
        void this.executeBatch(batchId)
          .catch(() => undefined)
          .finally(() => {
            this.activeExecutions = Math.max(0, this.activeExecutions - 1);
            this.executions.delete(batchId);
          });
      },
    });
    this.executor = new StorageCleanupExecutor({
      services: this.services,
      repo: this.repo,
      occupancy: this.occupancyService,
      native: () => this.native,
      iso: () => this.iso(),
      pauseState: () => this.pauseState(),
      setPaused: (paused, reason) => this.setPaused(paused, reason),
      emitUpdated: (batchId) => this.emitUpdated(batchId ?? null),
      stopReason: (batchId) => this.executions.get(batchId) ?? null,
      isDisposed: () => this.disposed,
      epoch: () => this.epoch,
      isResetting: () => this.isResetting(),
      replanAfterBatch: () => this.replanAfterBatch(),
      batchItems: (batchId) => this.batchItems(batchId),
      recordItemNotMoved: (batchId, item, reason) =>
        this.recordItemNotMoved(batchId, item, reason),
      recordResult: (input) => this.recordResult(input),
      setLastReason: (reason) => {
        this.lastReason = reason;
      },
    });
  }

  /** Test seam for a platform-native helper implementation. */
  setNative(native: NativeTrash): void {
    this.native = native;
  }

  private iso(): string {
    return this.services.clock.iso();
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    this.activeOperations += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.activeOperations = Math.max(0, this.activeOperations - 1);
    };
    const run = this.chain.then(work, work).then(
      (value) => {
        release();
        return value;
      },
      (error: unknown) => {
        release();
        throw error;
      },
    );
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** 备份合并期间不能并行执行清理或确认旧上限。 */
  serializeBackupRestore<T>(apply: () => T): Promise<T> {
    return this.serialize(async () => {
      this.assertNotResetting();
      return apply();
    });
  }

  /** True while cleanup is executing, planning or holding queued work. */
  get busy(): boolean {
    return (
      this.activeExecutions > 0 ||
      this.activeOperations > 0 ||
      this.repo.executingBatchIds().length > 0
    );
  }

  isResetting(): boolean {
    return this.resetting || Boolean(this.services.resetting);
  }

  private assertNotResetting(): void {
    if (this.isResetting())
      throw new AppError('DIAGNOSTIC_CONFLICT', '正在重置应用，请稍后重试');
  }

  /** Stop scheduling new work and invalidate async writers before a data reset. */
  beginReset(): void {
    this.resetting = true;
    this.epoch += 1;
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    this.reconcileTimer = null;
  }

  endReset(): void {
    this.resetting = false;
  }

  /** Register trigger listeners and recover any interrupted batch. */
  start(): void {
    if (this.booted) return;
    this.booted = true;
    this.unsubscribers.push(
      this.services.events.on((event) => {
        switch (event.type) {
          case "upload:updated":
            if (event.data.status === "running" || event.data.status === "queued") return;
            break;
          case "pipeline:updated":
            if (["running", "queued"].includes(event.data.run?.status)) return;
            break;
          case "recording:updated":
            // Growth is sampled by the periodic check. Finishing a recording
            // or releasing a task still schedules a prompt reconciliation.
            if (["recording", "reconnecting", "pending", "processing"].includes(event.data.state)) return;
            break;
          case "export:updated":
            if (["queued", "running"].includes(event.data.status)) return;
            break;
          case "recording:deleted":
          case "clip-queue:updated":
            break;
          default:
            return;
        }
        this.scheduleReconcile();
      }),
    );
    // Recording growth and long-idle states still need periodic re-evaluation.
    this.periodicTimer = setInterval(() => {
      const epoch = this.epoch;
      void archiveStorageHistory(this.services.db, this.services.clock.now(), () =>
        !this.disposed && !this.isResetting() && epoch === this.epoch && !this.busy &&
        !this.services.manager.activeRecordingCount && !this.services.recordings.activeCount() &&
        !this.activeBatch()
      ).catch(() => undefined);
      this.scheduleReconcile();
    }, 60_000);
    this.periodicTimer.unref?.();
    void this.recoverOnBoot().catch(() => undefined);
  }

  /** Clear in-memory cleanup state after a full data reset. */
  resetRuntimeState(): void {
    this.pauseWriteFailed = false;
    this.lastReason = null;
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    this.reconcileTimer = null;
  }

  dispose(): void {
    this.disposed = true;
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    this.reconcileTimer = null;
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    this.periodicTimer = null;
    for (const off of this.unsubscribers.splice(0)) off();
  }

  private canPlanInBackground(): boolean {
    if (this.disposed || this.isResetting() || this.activeExecutions) return false;
    const state = this.pauseState();
    return state.enabled && !state.paused && !this.activeBatch() && this.repo.hasLimits();
  }

  private scheduleReconcile(): void {
    if (this.reconcileTimer || !this.canPlanInBackground()) return;
    if (this.backgroundRunning) {
      this.backgroundDirty = true;
      return;
    }
    const epoch = this.epoch;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      if (!this.canPlanInBackground()) return;
      this.backgroundRunning = true;
      void this.serialize(async () => {
        if (epoch !== this.epoch || !this.canPlanInBackground()) return;
        const plan = await this.planSelection();
        if (plan.selected.length && epoch === this.epoch && this.canPlanInBackground())
          await this.createBatchFromPlan(plan);
      }).catch(() => undefined).finally(() => {
        this.backgroundRunning = false;
        if (this.backgroundDirty) {
          this.backgroundDirty = false;
          this.scheduleReconcile();
        }
      });
    }, 600);
  }

  private pauseState(): {
    paused: boolean;
    reason: string | null;
    enabled: boolean;
  } {
    const row = this.repo.cleanupState();
    return {
      paused: row.paused || this.pauseWriteFailed,
      reason: row.paused || this.pauseWriteFailed ? this.lastReason : null,
      enabled: row.enabled,
    };
  }

  private setPaused(paused: boolean, reason: string | null): void {
    // Fail closed in memory if the database itself cannot persist an emergency pause.
    if (paused) {
      this.pauseWriteFailed = true;
      this.lastReason = reason;
    }
    this.repo.setPaused(paused, this.iso());
    this.pauseWriteFailed = false;
    this.lastReason = paused ? reason : null;
  }

  private setEnabledState(enabled: boolean): void {
    this.repo.setEnabled(enabled, this.iso());
    this.lastReason = null;
  }

  globalLimit(): number {
    return this.repo.limit("global");
  }

  roomLimit(roomId: string): number {
    return this.repo.limit("room:" + roomId);
  }

  private emitUpdated(batchId: string | null = null): void {
    const batch = batchId ? this.repo.getBatch(batchId) : undefined;
    this.services.events.emit({
      type: "storage:updated",
      data: { batchId, status: batch?.status ?? "changed" },
    });
  }

  private async recoverOnBoot(): Promise<void> {
    // Never silently continue a countdown the user did not see before restart.
    for (const row of this.repo.pendingBatches()) {
      this.repo.setBatchStatus(
        row.id,
        "pending",
        "cancelled",
        "服务重启，批次已取消并重新核对",
        this.iso(),
      );
    }
    // A journal left pending after a failed result transaction survives even
    // when the batch itself could be closed but the pause could not be saved.
    if (this.repo.hasPendingOperations() && !this.pauseState().paused)
      this.setPaused(true, "上次清理中断，已暂停自动清理等待核对");
    // Batches interrupted mid-move must not blindly resubmit files.
    for (const id of this.repo.executingBatchIds()) {
      const pending = this.repo.pendingOpsForBatch(id);
      for (const op of pending) {
        const exists = await lstat(op.path).then(
          () => true,
          () => false,
        );
        this.repo.updateTrashOp(
          op.id,
          exists ? "interrupted" : "unconfirmed",
          exists
            ? "服务重启中断，文件仍保留在原位置"
            : "服务重启中断，移动结果待调查，文件占用保持计入",
          this.iso(),
        );
      }
      this.repo.setBatchStatus(
        id,
        "executing",
        "completed",
        "服务重启中断，已提交文件不再自动重试",
        this.iso(),
      );
    }
    // If a crash happened after a file was marked trashed but before the
    // recording's trash summary was written, materialize the partial result so
    // the remaining files are never blindly resubmitted as a fresh group.
    const byRecording = new Map<string, string[]>();
    for (const row of this.repo.trashedFileRows()) {
      const list = byRecording.get(row.recording_id) ?? [];
      list.push(row.path);
      byRecording.set(row.recording_id, list);
    }
    for (const [recordingId, moved] of byRecording) {
      if (this.repo.recordingTrashRow(recordingId)) continue;
      if (!this.repo.recordingExists(recordingId)) continue;
      this.repo.insertRecordingTrash(
        recordingId,
        this.repo.countPresentFiles(recordingId) > 0 ? "partial" : "complete",
        "global",
        moved,
        this.iso(),
      );
    }
    this.emitUpdated();
    // Disabled cleanup must not touch the disk or populate shared volume caches
    // during startup; only an enabled policy needs a fresh reconcile.
    if (this.canPlanInBackground()) await this.replanAfterBatch();
  }

  private batchItems(batchId: string): BatchItemRow[] {
    return this.batchController.batchItems(batchId);
  }

  batchView(): BatchView | null {
    return this.batchController.batchView();
  }

  private createBatchFromPlan(plan: PlanResult): Promise<BatchView | null> {
    return this.batchController.createBatchFromPlan(plan);
  }

  private recordResult(input: ResultInput): void {
    if (this.isResetting()) return;
    this.batchController.recordResult(input);
  }

  private recordItemNotMoved(
    batchId: string,
    item: BatchItemRow,
    reason: string,
  ): void {
    if (this.isResetting()) return;
    this.batchController.recordItemNotMoved(batchId, item, reason);
  }

  private async planSelection(
    overrides?: PlanOverrides,
    state?: OccupancyState,
  ): Promise<PlanResult> {
    this.assertNotResetting();
    const current = state ?? (await this.occupancyService.collect());
    const safety = this.repo.loadSafetyContext();
    return planStorageSelection(
      this.services,
      this.repo,
      current,
      safety,
      overrides,
    );
  }

  private cancelPendingBatches(
    predicate?: (items: BatchItemRow[]) => boolean,
    reason = "存储策略已更新，批次已取消",
  ): void {
    this.batchController.cancelPendingBatches(predicate, reason);
  }

  private async replanAfterBatch(): Promise<void> {
    await this.serialize(async () => {
      if (this.isResetting()) return;
      const state = this.pauseState();
      if (!state.enabled || state.paused) return;
      if (this.activeBatch()) return;
      const plan = await this.planSelection();
      if (plan.selected.length && !this.activeBatch())
        await this.createBatchFromPlan(plan);
      this.emitUpdated();
    });
  }

  private activeBatch() {
    return this.batchController.activeBatch();
  }

  async reconcile(): Promise<StorageSnapshot> {
    return this.serialize(async () => {
      if (this.isResetting()) return this.snapshotUnlocked();
      return this.reconcileCore(false);
    });
  }

  /** Shared planning/reconcile flow; callers own serialization and reset guards. */
  private async reconcileCore(cancelWhenDisabled: boolean): Promise<StorageSnapshot> {
    const state = this.pauseState();
    if (!state.enabled) {
      if (cancelWhenDisabled) {
        this.cancelPendingBatches(undefined, '自动清理已关闭');
        this.emitUpdated();
      }
      return this.snapshotUnlocked();
    }
    if (this.activeBatch()) return this.snapshotUnlocked();
    let plan: PlanResult | undefined;
    if (!state.paused) {
      plan = await this.planSelection();
      if (plan.selected.length) await this.createBatchFromPlan(plan);
    }
    this.emitUpdated();
    return plan
      ? this.buildSnapshotUnlocked(plan.state, plan)
      : this.snapshotUnlocked();
  }

  private async buildSnapshotUnlocked(
    state: OccupancyState,
    plan?: PlanResult,
  ): Promise<StorageSnapshot> {
    const pause = this.pauseState();
    const availability = await this.native.availability();
    const globalLimit = this.repo.limit("global");
    const globalOccupied = state.occupancy.heldBytes;
    const roomViews = this.repo.rooms().map((room) => {
      const limit = this.repo.limit("room:" + room.id);
      const occupied = state.heldByRoom.get(room.id) ?? 0;
      const effective = limit > 0 ? limit : 0;
      const over = limit > 0 && occupied > limit ? occupied - limit : 0;
      return {
        id: room.id,
        name: room.name,
        platform: room.platform,
        limitBytes: limit,
        occupiedBytes: occupied,
        overBytes: over,
        effectiveLimitBytes: effective,
      };
    });
    const protectedViews: StorageSnapshot["protected"] = [];
    for (const row of this.repo.listProtectedRows()) {
      const entry = state.recordings.get(row.recording_id);
      const status = entry?.primaryAvailability ?? "unknown";
      const files = Array.from(entry?.files.values() ?? [], (file) => file.row);
      // Keep protection for remaining segments and for files that return later.
      if (status === "deleted" && !files.length) continue;
      protectedViews.push({
        recordingId: row.recording_id,
        title: row.stream_title,
        roomId: row.room_id,
        roomName: row.room_name,
        availability: status === "deleted" ? "unknown" : status,
        sizeBytes: files.reduce((sum, file) => sum + file.size_bytes, 0),
        paths: files.map((file) => file.path),
        createdAt: row.created_at,
      });
    }
    const resultViews: StorageResultView[] = this.repo
      .listResultRows(MAX_RECENT_RESULTS)
      .map((row) => ({
        id: String(row.id),
        recordingId: (row.recording_id as string | null) ?? null,
        roomId: (row.room_id as string | null) ?? null,
        recordingTitle:
          ((row.resolved_title ?? row.recording_title) as string | null) ??
          null,
        roomName:
          ((row.resolved_room_name ?? row.room_name) as string | null) ?? null,
        fileNames: parseJsonArray<string>(row.file_names as string | null),
        status: row.status as StorageResultView["status"],
        movedFiles: Number(row.moved_files ?? 0),
        totalFiles: Number(row.total_files ?? 0),
        movedBytes: Number(row.moved_bytes ?? 0),
        reason: (row.reason as string | null) ?? null,
        createdAt: String(row.created_at),
      }));
    let blocked: BlockedReason[] = [];
    const overGlobal = globalLimit > 0 && globalOccupied > globalLimit;
    const overRooms = roomViews.filter((room) => room.overBytes > 0);
    let previewPlan = plan;
    if (plan) {
      blocked = plan.reasons;
    } else if (
      !this.isResetting() &&
      pause.enabled &&
      !pause.paused &&
      (overGlobal || overRooms.length)
    ) {
      previewPlan = await this.planSelection(undefined, state);
      blocked = previewPlan.reasons;
    } else if (
      !this.isResetting() &&
      pause.enabled &&
      pause.paused &&
      (overGlobal || overRooms.length)
    ) {
      // Paused cleanup has no active batch, but the settings room table still
      // previews what would be cleaned and protects recordings removed there.
      previewPlan = await this.planSelection(undefined, state).catch(
        () => undefined,
      );
    }
    const uncleanable =
      pause.enabled && previewPlan ? previewPlan.uncleanable : [];
    const preview =
      pause.enabled && !this.activeBatch() && previewPlan
        ? previewPlan.selected.map((item) => {
            const primary =
              item.files.find((file) => file.role === "primary") ??
              item.files[0]!;
            return {
              recordingId: item.recording.id,
              roomId: item.recording.roomId,
              roomName: item.roomName,
              title: item.recording.streamTitle,
              hitScope: item.hitScope,
              sizeBytes: item.sizeBytes,
              primaryPath: primary.path,
              fileCreatedAt: primary.createdAt ?? null,
              startedAt: item.recording.startedAt,
              files: item.files.map((file) => ({
                path: file.path,
                role: file.role,
                sizeBytes: file.sizeBytes,
                createdAt: file.createdAt ?? null,
              })),
            };
          })
        : [];
    return {
      enabled: pause.enabled,
      paused: pause.paused,
      pausedReason: pause.paused ? "自动清理已暂停" : null,
      native: availability,
      occupancy: state.occupancy,
      global: {
        limitBytes: globalLimit,
        occupiedBytes: globalOccupied,
        overBytes: overGlobal ? globalOccupied - globalLimit : 0,
        effectiveLimitBytes: globalLimit,
      },
      rooms: roomViews,
      protected: protectedViews,
      pendingReview: this.repo.listPendingReview(),
      results: resultViews,
      batch: this.batchView(),
      preview,
      uncleanable,
      blocked,
      lastReason: this.lastReason,
    };
  }

  private async snapshotUnlocked(): Promise<StorageSnapshot> {
    const state = await this.occupancyService.collect();
    return this.buildSnapshotUnlocked(state);
  }

  async snapshot(): Promise<StorageSnapshot> {
    return this.snapshotUnlocked();
  }

  private validateLimit(value: unknown): number {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      throw new AppError(
        "CONFIG_INVALID",
        "存储上限必须是不小于 0 的整数（字节）。",
      );
    }
    return value;
  }

  /** Prospective limits used to preview and to re-verify a confirmation. */
  private buildOverrides(
    scope: "global" | string,
    roomId: string | null,
    value: number,
  ): PlanOverrides {
    if (scope === "global") return { globalLimit: value };
    const roomLimits = new Map<string, number>();
    for (const room of this.repo.roomIdsAndNames()) {
      roomLimits.set(room.id, room.id === roomId ? value : this.roomLimit(room.id));
    }
    roomLimits.set(roomId!, value);
    return { roomLimits };
  }

  /** Persist the exact candidate snapshot the user is about to confirm. */
  private confirmationResult(
    scope: string,
    value: number,
    plan: PlanResult,
  ): LimitChangeResult {
    const confirmationId = randomUUID();
    this.repo.createConfirmation(
      confirmationId,
      scope,
      value,
      this.repo.policyVersion(),
      JSON.stringify(
        plan.selected.map((item) => ({
          recordingId: item.recording.id,
          sizeBytes: item.sizeBytes,
          files: item.files.map((file) => ({
            path: file.path,
            fingerprint: file.fingerprint,
            sizeBytes: file.sizeBytes,
            volumeRoot: file.volumeRoot,
            volumeId: file.volumeId,
          })),
        })),
      ),
      this.iso(),
    );
    const uncleanableCount = plan.uncleanable.filter(
      (item) => scope === "global" || scope === "room:" + item.roomId,
    ).length;
    return {
      status: "confirmation_required",
      confirmationId,
      candidateCount: plan.selected.length,
      candidateBytes: plan.selected.reduce((sum, item) => sum + item.sizeBytes, 0),
      uncleanableCount,
      candidates: plan.selected.map((item) => ({
        recordingId: item.recording.id,
        title: item.recording.streamTitle,
        roomName: item.roomName,
        sizeBytes: item.sizeBytes,
        hitScope: item.hitScope,
      })),
    };
  }

  /**
   * A confirmation may only ever shrink. Every candidate that is still needed
   * must be present in the snapshot with the same recording id and the same
   * verified files (path, fingerprint, size and storage device identity).
   */
  private confirmationCovers(
    snapshot: Array<{
      recordingId: string;
      files: Array<{
        path: string;
        fingerprint: string;
        sizeBytes: number;
        volumeRoot: string;
        volumeId: string | null;
      }>;
    }>,
    plan: PlanResult,
  ): boolean {
    for (const item of plan.selected) {
      const entry = snapshot.find((row) => row.recordingId === item.recording.id);
      if (!entry) return false;
      if (entry.files.length !== item.files.length) return false;
      for (const file of item.files) {
        const match = entry.files.find((row) => row.path === file.path);
        if (!match) return false;
        if (
          match.fingerprint !== file.fingerprint ||
          match.sizeBytes !== file.sizeBytes ||
          match.volumeRoot !== file.volumeRoot ||
          (match.volumeId ?? null) !== (file.volumeId ?? null)
        )
          return false;
      }
    }
    return true;
  }

  private async applyLimitChange(
    scope: "global" | string,
    valueInput: unknown,
    confirm: boolean,
    confirmationId?: string,
  ): Promise<LimitChangeResult> {
    const value = this.validateLimit(valueInput);
    return this.serialize(async () => {
      this.assertNotResetting();
      const roomId = scope === "global" ? null : scope.slice("room:".length);
      const cancelRelated = () => {
        this.cancelPendingBatches(
          (items) =>
            scope === "global" ||
            items.some(
              (item) => item.hit_scope === scope || item.room_id === roomId,
            ),
        );
      };
      // While auto-cleanup is off, saving limits only persists the policy and
      // never previews or schedules any cleanup.
      if (!this.pauseState().enabled) {
        this.repo.saveLimit(scope, value, this.iso());
        cancelRelated();
        this.emitUpdated();
        return {
          status: "saved",
          snapshot: await this.snapshotUnlocked(),
        };
      }
      // Clearing a limit never moves immediately and cancels related previews.
      if (value === 0) {
        let nowState: OccupancyState | undefined;
        const globalLimit = this.repo.limit("global");
        if (roomId && globalLimit > 0) {
          nowState = await this.occupancyService.collect();
          // Without this, global quota replanning would immediately re-select
          // files that were triggered by the room limit being switched off.
          await this.protectRoomScheduledRecordings(roomId, nowState);
        }
        this.repo.saveLimit(scope, 0, this.iso());
        cancelRelated();
        this.emitUpdated();
        const state = this.pauseState();
        if (state.enabled && !state.paused) {
          const planState =
            nowState ?? (await this.occupancyService.collect());
          const plan = await this.planSelection(undefined, planState);
          if (plan.selected.length) await this.createBatchFromPlan(plan);
          this.emitUpdated();
          return {
            status: "saved",
            snapshot: await this.buildSnapshotUnlocked(planState, plan),
          };
        }
        return {
          status: "saved",
          snapshot: await this.snapshotUnlocked(),
        };
      }
      const nowState = await this.occupancyService.collect();
      const current =
        scope === "global"
          ? nowState.occupancy.heldBytes
          : (nowState.heldByRoom.get(roomId!) ?? 0);
      if (current <= value) {
        // Choosing a value at or above current occupancy does not move
        // anything immediately, but stale related previews must be cancelled.
        this.repo.saveLimit(scope, value, this.iso());
        cancelRelated();
        this.emitUpdated();
        return {
          status: "saved",
          snapshot: await this.buildSnapshotUnlocked(nowState),
        };
      }
      // Any positive value below current occupancy (including 0 -> positive)
      // must preview the recordings first and wait for explicit confirmation.
      const overrides = this.buildOverrides(scope, roomId, value);
      const plan = await this.planSelection(overrides, nowState);
      if (!confirm) return this.confirmationResult(scope, value, plan);
      // A confirmation is only trustworthy when it carries the token of the
      // candidate snapshot the user actually saw. There is deliberately no
      // token-free path: an unbound confirmation could silently execute a plan
      // that grew since the preview.
      if (!confirmationId) return this.confirmationResult(scope, value, plan);
      // Consuming the token and validating it is one atomic step, so a repeated
      // or concurrent confirmation can never succeed twice, and an expired or
      // policy-stale token is refused here as well.
      const notBefore = new Date(
        this.services.clock.now() - CONFIRMATION_TTL_MS,
      ).toISOString();
      const record = this.repo.consumeConfirmation(
        confirmationId,
        scope,
        value,
        this.repo.policyVersion(),
        notBefore,
      );
      if (!record) return this.confirmationResult(scope, value, plan);
      let snapshot: Parameters<StorageCleanup["confirmationCovers"]>[0] = [];
      try {
        snapshot = JSON.parse(record.candidates);
      } catch {
        return this.confirmationResult(scope, value, plan);
      }
      if (!this.confirmationCovers(snapshot, plan))
        return this.confirmationResult(scope, value, plan);
      this.repo.saveLimit(scope, value, this.iso());
      cancelRelated();
      await this.createBatchFromPlan(plan);
      this.emitUpdated();
      return {
        status: "saved",
        snapshot: await this.buildSnapshotUnlocked(nowState, plan),
      };
    });
  }

  updateGlobalLimit(
    value: unknown,
    confirm = false,
    confirmationId?: string,
  ): Promise<LimitChangeResult> {
    return this.applyLimitChange("global", value, confirm, confirmationId);
  }

  updateRoomLimit(
    roomId: string,
    value: unknown,
    confirm = false,
    confirmationId?: string,
  ): Promise<LimitChangeResult> {
    const room = this.services.rooms.get(roomId);
    if (!room) throw new AppError("RESOURCE_NOT_FOUND", "直播间不存在");
    return this.applyLimitChange(
      "room:" + roomId,
      value,
      confirm,
      confirmationId,
    );
  }

  private requestStop(disable: boolean): Promise<StorageSnapshot> {
    const reason = disable ? "自动清理已关闭" : "自动清理已暂停";
    const stop = { reason };
    this.pendingStops.add(stop);
    for (const id of this.executions.keys()) this.executions.set(id, reason);
    return this.serialize(async () => {
      try {
        this.assertNotResetting();
        if (disable) {
          // Keep the in-memory pause if disabling cannot be persisted.
          this.pauseWriteFailed = true;
          this.setEnabledState(false);
          this.pauseWriteFailed = false;
        } else {
          this.setPaused(true, "用户暂停了自动清理");
        }
        this.cancelPendingBatches(undefined, reason);
      } finally {
        this.pendingStops.delete(stop);
      }
      this.emitUpdated();
      return this.snapshotUnlocked();
    });
  }

  setEnabled(enabled: boolean): Promise<StorageSnapshot> {
    if (!enabled) return this.requestStop(true);
    return this.serialize(async () => {
      this.assertNotResetting();
      this.setEnabledState(true);
      this.emitUpdated();
      return this.reconcileUnlocked();
    });
  }

  pause(): Promise<StorageSnapshot> {
    return this.requestStop(false);
  }

  resume(): Promise<StorageSnapshot> {
    return this.serialize(async () => {
      this.assertNotResetting();
      this.setPaused(false, null);
      this.emitUpdated();
      return this.reconcileUnlocked();
    });
  }

  private async reconcileUnlocked(): Promise<StorageSnapshot> {
    if (this.isResetting()) return this.snapshotUnlocked();
    return this.reconcileCore(true);
  }

  manualCheck(): Promise<StorageSnapshot> {
    return this.serialize(async () => {
      if (this.isResetting()) return this.snapshotUnlocked();
      const state = this.pauseState();
      if (!state.enabled || state.paused) return this.snapshotUnlocked();
      // Manual check always re-evaluates current state; an existing preview
      // batch is preserved so a refresh never resets its countdown.
      return this.reconcileUnlocked();
    });
  }

  async tick(batchId: string, revision?: number) {
    return this.serialize(async () => {
      if (this.isResetting()) return null;
      return this.batchController.tick(batchId, revision);
    });
  }

  pauseCountdown(batchId: string): Promise<BatchView | null> {
    return this.serialize(async () => {
      if (this.isResetting()) return null;
      return this.batchController.pauseCountdown(batchId);
    });
  }

  executeBatchNow(batchId: string): Promise<BatchView | null> {
    return this.serialize(async () => {
      this.assertNotResetting();
      return this.batchController.executeBatchNow(batchId);
    });
  }

  removeBatchItem(
    batchId: string,
    recordingId: string,
  ): Promise<BatchView | null> {
    return this.serialize(async () => {
      this.assertNotResetting();
      return this.batchController.removeBatchItem(batchId, recordingId);
    });
  }

  /**
   * A room switched to "不自动清理" must not keep its already-scheduled
   * recordings in cleanup (including global quota replanning).
   */
  private async protectRoomScheduledRecordings(
    roomId: string,
    currentState?: OccupancyState,
  ): Promise<void> {
    const batch = this.activeBatch();
    const ids = new Set<string>();
    if (batch) {
      for (const item of this.batchItems(batch.id)) {
        if (item.room_id === roomId) ids.add(item.recording_id);
      }
    } else {
      const state = currentState ?? (await this.occupancyService.collect());
      const plan = await this.planSelection(undefined, state).catch(
        () => undefined,
      );
      for (const item of plan?.selected ?? []) {
        if (item.recording.roomId === roomId)
          ids.add(item.recording.id);
      }
    }
    for (const id of ids) this.repo.insertProtected(id, this.iso());
  }

  /** Remove a previewed recording from future cleanup by protecting it. */
  protectRecording(recordingId: string): Promise<StorageSnapshot> {
    return this.serialize(async () => {
      this.assertNotResetting();
      if (!this.repo.recordingExists(recordingId))
        throw new AppError("RESOURCE_NOT_FOUND", "录像不存在");
      this.repo.insertProtected(recordingId, this.iso());
      this.emitUpdated();
      return this.snapshotUnlocked();
    });
  }

  cancelBatch(batchId: string): Promise<StorageSnapshot> {
    return this.serialize(async () => {
      this.assertNotResetting();
      this.batchController.cancelBatch(batchId);
      return this.snapshotUnlocked();
    });
  }

  batchCancel(batchId: string): Promise<{ batch: BatchView | null }> {
    return this.serialize(async () => {
      this.assertNotResetting();
      return this.batchController.batchCancel(batchId);
    });
  }

  restoreProtection(recordingId: string): Promise<StorageSnapshot> {
    return this.serialize(async () => {
      this.assertNotResetting();
      this.repo.deleteProtected(recordingId);
      this.emitUpdated();
      return this.snapshotUnlocked();
    });
  }

  /** Re-verify quarantined move operations after explicit user confirmation. */
  reviewRecording(
    recordingId: string,
    action: "verify" | "confirm-missing" = "verify",
  ): Promise<{
    resolved: boolean;
    reason: string | null;
    canConfirmMissing: boolean;
    snapshot: StorageSnapshot;
  }> {
    return this.serialize(async () => {
      this.assertNotResetting();
      if (this.repo.recordingHasExecutingBatch(recordingId)) {
        throw new AppError(
          "DIAGNOSTIC_CONFLICT",
          "录像正在执行自动清理，暂时不能人工解除保护",
        );
      }
      const ops = this.repo.quarantineOpsForRecording(recordingId);
      if (!ops.length)
        throw new AppError('RESOURCE_NOT_FOUND', '没有待核对的录像');
      const manifest = this.services.recordingFiles.manifestEntries(recordingId);
      const byPath = new Map(manifest.map((row) => [row.path, row]));
      const now = this.iso();
      let failure: string | null = null;
      let canConfirmMissing = false;
      for (const op of ops) {
        const row = byPath.get(op.path);
        if (!row || !row.fingerprint) {
          failure = '视频文件归属清单不完整，无法解除保护';
          continue;
        }
        // Verify the original operation fingerprint against the current
        // manifest before trusting the file currently sitting at the path.
        if (
          !op.fingerprint ||
          op.fingerprint !== row.fingerprint ||
          op.size_bytes !== row.size_bytes
        ) {
          failure = '移动操作与当前文件指纹不一致，已继续保护';
          continue;
        }
        const check = await this.occupancyService.inspectManifestFile(row);
        if (check.status === 'problem') {
          failure = check.reason;
          continue;
        }
        if (check.status === 'missing') {
          if (action !== 'confirm-missing') {
            failure =
              '原位置文件缺失，移动结果无法确认；如果确认文件已移出，请人工确认原位置缺失';
            canConfirmMissing = true;
            continue;
          }
          const recording = this.services.recordings.get(recordingId);
          let resolved = false;
          this.repo.transaction(() => {
            resolved = this.repo.resolveTrashOp(
              op.id,
              { status: op.status, updatedAt: op.updated_at },
              '已人工确认：原位置文件缺失，未记录为成功移入回收站',
              now,
            );
            if (!resolved) return;
            this.repo.markManifestMissing(recordingId, row.path, now);
            this.recordResult({
              batchId: op.batch_id,
              recordingId,
              roomId: recording?.roomId ?? null,
              recordingTitle: recording?.streamTitle ?? null,
              roomName: recording?.roomName ?? null,
              fileNames: [path.basename(op.path)],
              status: 'not_moved',
              movedFiles: 0,
              totalFiles: 1,
              movedBytes: 0,
              reason: '已人工确认原位置文件缺失，未记录为成功移入回收站',
            });
          });
          if (!resolved) {
            failure = '移动操作状态已并发变化，请重新核对';
            continue;
          }
          continue;
        }
        if (action === 'confirm-missing') {
          failure = '视频文件仍在原位置，请使用重新核对';
          continue;
        }
        let resolved = false;
        this.repo.transaction(() => {
          resolved = this.repo.resolveTrashOp(
            op.id,
            { status: op.status, updatedAt: op.updated_at },
            '已人工核对：文件仍在原位置且身份一致',
            now,
          );
          if (resolved) this.occupancyService.applyRestoredFile(row, now);
        });
        if (!resolved) {
          failure = '移动操作状态已并发变化，请重新核对';
          continue;
        }
      }
      const remaining = this.repo.quarantineOpsForRecording(recordingId);
      const resolved = remaining.length === 0 && failure === null;
      this.emitUpdated();
      return {
        resolved,
        reason: failure ?? (resolved ? null : '仍有待核对的移动记录，已继续保护'),
        canConfirmMissing: !resolved && canConfirmMissing,
        snapshot: await this.snapshotUnlocked(),
      };
    });
  }

  private async executeBatch(batchId: string): Promise<void> {
    await this.executor.executeBatch(batchId);
  }
}
