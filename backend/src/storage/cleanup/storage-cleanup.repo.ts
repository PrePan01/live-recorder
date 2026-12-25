import { randomUUID } from 'node:crypto';
import type { DB } from '../../db/connection.js';
import { rowToRecording, type RecordingRow } from '../../db/repositories/recording.repo.js';
import type { Recording } from '../../types/index.js';
import type { RecordingSafetyContext } from '../recording-file-guard.js';
import {
  MAX_RECENT_RESULTS,
  type BatchItemRow,
  type BatchRow,
  type ManifestRow,
  type ResultInput,
  type StoragePendingReviewView,
} from './storage-cleanup-types.js';

/**
 * Abnormal trash operations that need explicit review. A normal pending op
 * whose batch is still executing is in-flight work, not a stuck record.
 */
function quarantineCondition(alias = ''): string {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  return `(
    ${col('status')} IN ('pending','unconfirmed','interrupted')
    OR (${col('status')}='failed' AND ${col('error')} LIKE '服务重启中断%')
    OR (${col('status')}='not_attempted' AND EXISTS (
      SELECT 1 FROM recording_trash t WHERE t.recording_id=${col('recording_id')}
    ))
  ) AND NOT (
    ${col('status')}='pending'
    AND ${col('batch_id')} IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM storage_trash_batches b
      WHERE b.id=${col('batch_id')} AND b.status='executing'
    )
  )`;
}

function queueReason(status: string): string {
  return status === 'pending'
    ? '上次移入回收站的操作尚未完成，等待核对'
    : status === 'not_attempted'
      ? '同组仅部分文件移入回收站，剩余文件未执行，等待核对'
      : '上次移入回收站结果待核对，该录像已暂停自动清理';
}

function exportRecordingIds(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

export interface NewBatchItem {
  recordingId: string;
  position: number;
  roomId: string;
  roomName: string;
  title: string;
  startedAt: string;
  primaryPath: string;
  primaryCreatedAt: string | null;
  hitScope: string;
  sizeBytes: number;
  files: string;
}

export interface PendingTrashOp {
  id: string;
  recording_id: string;
  path: string;
  size_bytes: number;
}

export class StorageCleanupRepo {
  constructor(private readonly db: DB) {}

  limit(scope: string): number {
    const row = this.db
      .prepare("SELECT limit_bytes FROM storage_limits WHERE scope=?")
      .get(scope) as { limit_bytes: number } | undefined;
    const value = Number(row?.limit_bytes ?? 0);
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  }

  saveLimit(scope: string, value: number, iso: string): void {
    this.db.transaction(() => {
      if (value === 0) {
        this.db.prepare("DELETE FROM storage_limits WHERE scope=?").run(scope);
      } else {
        this.db
          .prepare(
            `INSERT INTO storage_limits(scope,limit_bytes,updated_at) VALUES (?,?,?)
             ON CONFLICT(scope) DO UPDATE SET limit_bytes=excluded.limit_bytes, updated_at=excluded.updated_at`,
          )
          .run(scope, value, iso);
      }
      this.bumpPolicyVersion(iso);
    })();
  }

  /** Monotonic policy epoch; every mutator bumps it so old batches expire. */
  policyVersion(): number {
    const row = this.db
      .prepare("SELECT policy_version FROM storage_cleanup_state WHERE id=1")
      .get() as { policy_version: number } | undefined;
    const value = Number(row?.policy_version ?? 0);
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  bumpPolicyVersion(iso: string): number {
    this.db
      .prepare(
        `INSERT INTO storage_cleanup_state(id,paused,updated_at,policy_version) VALUES (1,0,?,1)
         ON CONFLICT(id) DO UPDATE SET policy_version=storage_cleanup_state.policy_version+1, updated_at=excluded.updated_at`,
      )
      .run(iso);
    return this.policyVersion();
  }

  /**
   * Cheap aggregate digest of everything that feeds occupancy. Compared before
   * every quota decision so a manifest/recording change that never touched a
   * watched directory (a new derived file, a finished recording) still forces a
   * re-scan instead of a stale over-count.
   */
  stateDigest(): string {
    const manifest = this.db
      .prepare(
        `SELECT COUNT(*) AS files, COALESCE(SUM(size_bytes),0) AS bytes,
                COALESCE(SUM(state='present'),0) AS present,
                COALESCE(MAX(updated_at),'') AS updated
         FROM recording_video_files`,
      )
      .get() as Record<string, unknown>;
    const recordings = this.db
      .prepare(
        `SELECT COUNT(*) AS rows, COALESCE(SUM(COALESCE(file_size_bytes,0)),0) AS bytes,
                COALESCE(SUM(state='completed'),0) AS completed
         FROM recordings`,
      )
      .get() as Record<string, unknown>;
    const trash = this.db
      .prepare(
        "SELECT COUNT(*) AS rows, COALESCE(MAX(updated_at),'') AS updated FROM recording_trash",
      )
      .get() as Record<string, unknown>;
    return JSON.stringify([manifest, recordings, trash]);
  }

  createConfirmation(
    id: string,
    scope: string,
    limitBytes: number,
    policyVersion: number,
    candidates: string,
    iso: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO storage_confirmations(id,scope,limit_bytes,policy_version,candidates,created_at)
         VALUES (?,?,?,?,?,?)`,
      )
      .run(id, scope, limitBytes, policyVersion, candidates, iso);
    // Keep the table bounded; only recent previews can still be confirmed.
    this.db
      .prepare(
        "DELETE FROM storage_confirmations WHERE id IN (SELECT id FROM storage_confirmations ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET 20)",
      )
      .run();
  }

  /**
   * Atomically take a confirmation token. The snapshot is only returned when
   * the token still exists with exactly the scope, limit, policy version and
   * freshness the caller validated, and it is deleted in the same transaction,
   * so a repeated or concurrent confirmation can never succeed twice.
   */
  consumeConfirmation(
    id: string,
    scope: string,
    limitBytes: number,
    policyVersion: number,
    notBeforeIso: string,
  ): { candidates: string } | undefined {
    return this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT candidates FROM storage_confirmations
           WHERE id=? AND scope=? AND limit_bytes=? AND policy_version=? AND created_at>=?`,
        )
        .get(id, scope, limitBytes, policyVersion, notBeforeIso) as
        | { candidates: string }
        | undefined;
      if (!row) return undefined;
      const deleted = this.db
        .prepare(
          `DELETE FROM storage_confirmations
           WHERE id=? AND scope=? AND limit_bytes=? AND policy_version=? AND created_at>=?`,
        )
        .run(id, scope, limitBytes, policyVersion, notBeforeIso);
      return deleted.changes > 0 ? row : undefined;
    })();
  }

  cleanupState(): { paused: boolean; enabled: boolean } {
    const row = this.db
      .prepare("SELECT paused, enabled FROM storage_cleanup_state WHERE id=1")
      .get() as { paused: number; enabled: number } | undefined;
    return { paused: Boolean(row?.paused), enabled: Boolean(row?.enabled) };
  }

  setPaused(paused: boolean, iso: string): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO storage_cleanup_state(id,paused,updated_at) VALUES (1,?,?)
           ON CONFLICT(id) DO UPDATE SET paused=excluded.paused, updated_at=excluded.updated_at`,
        )
        .run(paused ? 1 : 0, iso);
      this.bumpPolicyVersion(iso);
    })();
  }

  setEnabled(enabled: boolean, iso: string): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO storage_cleanup_state(id,paused,enabled,updated_at) VALUES (1,0,?,?)
           ON CONFLICT(id) DO UPDATE SET paused=0, enabled=excluded.enabled, updated_at=excluded.updated_at`,
        )
        .run(enabled ? 1 : 0, iso);
      this.bumpPolicyVersion(iso);
    })();
  }

  loadSafetyContext(): RecordingSafetyContext {
    return this.readSafetyContext();
  }

  /** Fresh, single-recording safety check used by the execution loop. */
  loadSafetyForRecording(recordingId: string): RecordingSafetyContext {
    return this.readSafetyContext(recordingId);
  }

  private readSafetyContext(recordingId?: string): RecordingSafetyContext {
    const scope = recordingId ? ' AND recording_id=?' : '';
    const params = recordingId ? [recordingId] : [];
    const ids = (sql: string) =>
      new Set(
        (this.db.prepare(sql).all(...params) as Array<{ recording_id: string }>).map(
          (row) => row.recording_id,
        ),
      );
    const clipTable = this.db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='clip_queue'",
      )
      .get();
    const quarantined = new Map<string, string>();
    const ops = this.db
      .prepare(
        `SELECT o.recording_id, o.status FROM storage_trash_ops o WHERE ${quarantineCondition('o')}${recordingId ? ' AND o.recording_id=?' : ''}`,
      )
      .all(...params) as Array<{ recording_id: string; status: string }>;
    for (const op of ops) {
      const reason = queueReason(op.status);
      if (!quarantined.has(op.recording_id) || op.status !== 'pending')
        quarantined.set(op.recording_id, reason);
    }
    const exportBusyIds = new Set<string>();
    const exports = this.db
      .prepare(
        "SELECT recording_ids FROM export_jobs WHERE status IN ('queued','running')",
      )
      .all() as Array<{ recording_ids: string }>;
    for (const job of exports) {
      for (const id of exportRecordingIds(job.recording_ids)) {
        if (!recordingId || id === recordingId) exportBusyIds.add(id);
      }
    }
    return {
      protectedIds: ids("SELECT recording_id FROM storage_protected WHERE 1=1" + scope),
      pipelineBusyIds: ids(
        "SELECT DISTINCT recording_id FROM pipeline_runs WHERE status IN ('queued','running')" +
          scope,
      ),
      uploadBusyIds: ids(
        "SELECT DISTINCT recording_id FROM upload_jobs WHERE (status IN ('queued','running','unconfirmed') OR unconfirmed=1)" +
          scope,
      ),
      clipBusyIds: clipTable
        ? ids(
            "SELECT DISTINCT recording_id FROM clip_queue WHERE state IN ('queued','running','cancelling')" +
              scope,
          )
        : new Set<string>(),
      exportBusyIds,
      trashIds: ids("SELECT recording_id FROM recording_trash WHERE 1=1" + scope),
      quarantined,
    };
  }

  listPendingReview(): StoragePendingReviewView[] {
    const rows = this.db
      .prepare(
        `SELECT o.recording_id, o.path, o.status, r.stream_title, r.room_id, r.room_name
         FROM storage_trash_ops o
         JOIN recordings r ON r.id=o.recording_id
         WHERE ${quarantineCondition('o')}
         ORDER BY r.started_at, o.created_at, o.id`,
      )
      .all() as Array<{
      recording_id: string;
      path: string;
      status: string;
      stream_title: string | null;
      room_id: string;
      room_name: string | null;
    }>;
    const grouped = new Map<
      string,
      { title: string; roomId: string; roomName: string; reason: string; paths: string[] }
    >();
    for (const row of rows) {
      const existing = grouped.get(row.recording_id);
      const reason = queueReason(row.status);
      if (!existing) {
        grouped.set(row.recording_id, {
          title: row.stream_title ?? '',
          roomId: row.room_id,
          roomName: row.room_name ?? '',
          reason,
          paths: [row.path],
        });
      } else {
        if (existing.reason.startsWith('上次移入回收站的操作尚未完成') && row.status !== 'pending')
          existing.reason = reason;
        if (!existing.paths.includes(row.path)) existing.paths.push(row.path);
      }
    }
    return [...grouped.entries()].map(([recordingId, value]) => ({
      recordingId,
      ...value,
    }));
  }

  quarantineOpsForRecording(recordingId: string): Array<{
    id: string;
    batch_id: string | null;
    path: string;
    fingerprint: string | null;
    size_bytes: number;
    status: string;
    error: string | null;
    updated_at: string;
  }> {
    return this.db
      .prepare(
        `SELECT o.id, o.batch_id, o.path, o.fingerprint, o.size_bytes, o.status, o.error, o.updated_at
         FROM storage_trash_ops o
         WHERE o.recording_id=? AND ${quarantineCondition('o')}
         ORDER BY o.created_at, o.id`,
      )
      .all(recordingId) as Array<{
      id: string;
      batch_id: string | null;
      path: string;
      fingerprint: string | null;
      size_bytes: number;
      status: string;
      error: string | null;
      updated_at: string;
    }>;
  }

  recordingHasExecutingBatch(recordingId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM storage_trash_batch_items i
           JOIN storage_trash_batches b ON b.id=i.batch_id
           WHERE i.recording_id=? AND b.status='executing' LIMIT 1`,
        )
        .get(recordingId),
    );
  }

  /**
   * Resolve a quarantined op only if it is still the same abnormal row and
   * its batch is not executing. Returns false when a concurrent writer changed
   * the row so callers must not apply manifest side effects.
   */
  resolveTrashOp(
    id: string,
    expected: { status: string; updatedAt: string },
    error: string,
    iso: string,
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE storage_trash_ops AS o SET status='resolved', error=?, updated_at=?
         WHERE o.id=? AND o.status=? AND o.updated_at=? AND ${quarantineCondition('o')}`,
      )
      .run(error, iso, id, expected.status, expected.updatedAt);
    return result.changes > 0;
  }

  allRecordings(): Recording[] {
    const rows = this.db
      .prepare("SELECT * FROM recordings ORDER BY started_at, id")
      .all() as RecordingRow[];
    return rows.map((row) => rowToRecording(row));
  }

  allManifests(): ManifestRow[] {
    return this.db
      .prepare("SELECT * FROM recording_video_files ORDER BY recording_id, path")
      .all() as ManifestRow[];
  }

  allTrashRows(): Array<{
    recording_id: string;
    status: string;
    moved_files: string;
  }> {
    return this.db
      .prepare("SELECT recording_id, status, moved_files FROM recording_trash")
      .all() as Array<{ recording_id: string; status: string; moved_files: string }>;
  }

  trashedFileRows(): Array<{ recording_id: string; path: string }> {
    return this.db
      .prepare(
        "SELECT recording_id, path FROM recording_video_files WHERE state='trashed'",
      )
      .all() as Array<{ recording_id: string; path: string }>;
  }

  restorableFileRows(): Array<{ recording_id: string; path: string }> {
    return this.db
      .prepare(
        "SELECT recording_id, path FROM recording_video_files WHERE state IN ('trashed','missing')",
      )
      .all() as Array<{ recording_id: string; path: string }>;
  }

  legacyBinding(id: string):
    | { root: string; volume_id: string; fingerprint: string | null }
    | undefined {
    return this.db
      .prepare("SELECT * FROM recording_volumes WHERE recording_id=?")
      .get(id) as
      | { root: string; volume_id: string; fingerprint: string | null }
      | undefined;
  }

  recordingExists(id: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM recordings WHERE id=?").get(id),
    );
  }

  countPresentFiles(recordingId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS c FROM recording_video_files WHERE recording_id=? AND state='present'",
      )
      .get(recordingId) as { c: number };
    return row.c;
  }

  recordingTrashRow(id: string):
    | { status: string; moved_files: string }
    | undefined {
    return this.db
      .prepare("SELECT status, moved_files FROM recording_trash WHERE recording_id=?")
      .get(id) as { status: string; moved_files: string } | undefined;
  }

  insertRecordingTrash(
    recordingId: string,
    status: string,
    hitScope: string,
    movedFiles: string[],
    iso: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO recording_trash(recording_id,status,hit_scope,moved_files,trashed_at,updated_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(recording_id) DO UPDATE SET
           status=excluded.status, moved_files=excluded.moved_files, updated_at=excluded.updated_at`,
      )
      .run(
        recordingId,
        status,
        hitScope,
        JSON.stringify(movedFiles),
        iso,
        iso,
      );
  }

  updateRecordingTrashMoved(recordingId: string, movedFiles: string[], status: string, iso: string): void {
    this.db
      .prepare(
        "UPDATE recording_trash SET moved_files=?, status=?, updated_at=? WHERE recording_id=?",
      )
      .run(JSON.stringify(movedFiles), status, iso, recordingId);
  }

  deleteRecordingTrash(recordingId: string): void {
    this.db
      .prepare("DELETE FROM recording_trash WHERE recording_id=?")
      .run(recordingId);
  }

  markManifestTrashed(recordingId: string, filePath: string, iso: string): void {
    this.db
      .prepare(
        "UPDATE recording_video_files SET state='trashed', moved_at=?, updated_at=? WHERE recording_id=? AND path=?",
      )
      .run(iso, iso, recordingId, filePath);
  }

  markManifestMissing(recordingId: string, filePath: string, iso: string): void {
    this.db
      .prepare(
        "UPDATE recording_video_files SET state='missing', updated_at=? WHERE recording_id=? AND path=?",
      )
      .run(iso, recordingId, filePath);
  }

  restoreManifestPresent(recordingId: string, filePath: string, iso: string): void {
    this.db
      .prepare(
        "UPDATE recording_video_files SET state='present', moved_at=NULL, updated_at=? WHERE recording_id=? AND path=?",
      )
      .run(iso, recordingId, filePath);
  }

  listProtectedRows(): Array<{
    recording_id: string;
    created_at: string;
    stream_title: string;
    room_id: string;
    room_name: string;
  }> {
    return this.db
      .prepare(
        `SELECT p.recording_id, p.created_at, r.stream_title, r.room_id, r.room_name
         FROM storage_protected p JOIN recordings r ON r.id=p.recording_id
         ORDER BY p.created_at DESC`,
      )
      .all() as Array<{
      recording_id: string;
      created_at: string;
      stream_title: string;
      room_id: string;
      room_name: string;
    }>;
  }

  listResultRows(limit = MAX_RECENT_RESULTS): Array<Record<string, unknown>> {
    return this.db
      .prepare(
        `SELECT r.*,
                COALESCE(r.recording_title, rec.stream_title) AS resolved_title,
                COALESCE(r.room_name, rec.room_name, rm.display_name) AS resolved_room_name
         FROM storage_cleanup_results r
         LEFT JOIN recordings rec ON rec.id = r.recording_id
         LEFT JOIN rooms rm ON rm.id = r.room_id
         ORDER BY r.created_at DESC, r.id DESC LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;
  }

  rooms(): Array<{ id: string; name: string; platform: string }> {
    return this.db
      .prepare(
        "SELECT id, display_name AS name, platform FROM rooms ORDER BY created_at, id",
      )
      .all() as Array<{ id: string; name: string; platform: string }>;
  }

  roomIdsAndNames(): Array<{ id: string; name: string }> {
    return this.db
      .prepare("SELECT id, display_name AS name FROM rooms ORDER BY created_at, id")
      .all() as Array<{ id: string; name: string }>;
  }

  insertProtected(recordingId: string, iso: string): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO storage_protected(recording_id,created_at) VALUES (?,?)",
      )
      .run(recordingId, iso);
  }

  deleteProtected(recordingId: string): void {
    this.db
      .prepare("DELETE FROM storage_protected WHERE recording_id=?")
      .run(recordingId);
  }

  activeBatch(): BatchRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM storage_trash_batches WHERE status IN ('pending','executing') ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get() as BatchRow | undefined;
  }

  getBatch(batchId: string): BatchRow | undefined {
    return this.db
      .prepare("SELECT * FROM storage_trash_batches WHERE id=?")
      .get(batchId) as BatchRow | undefined;
  }

  batchItems(batchId: string): BatchItemRow[] {
    return this.db
      .prepare(
        "SELECT * FROM storage_trash_batch_items WHERE batch_id=? ORDER BY position, recording_id",
      )
      .all(batchId) as BatchItemRow[];
  }

  batchItem(batchId: string, recordingId: string): BatchItemRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM storage_trash_batch_items WHERE batch_id=? AND recording_id=?",
      )
      .get(batchId, recordingId) as BatchItemRow | undefined;
  }

  pendingBatches(): BatchRow[] {
    return this.db
      .prepare("SELECT * FROM storage_trash_batches WHERE status='pending'")
      .all() as BatchRow[];
  }

  executingBatchIds(): string[] {
    return (
      this.db
        .prepare("SELECT id FROM storage_trash_batches WHERE status='executing'")
        .all() as Array<{ id: string }>
    ).map((row) => row.id);
  }

  createBatchWithItems(
    batchId: string,
    iso: string,
    remainingMs: number,
    items: NewBatchItem[],
    policyVersion: number | null = this.policyVersion(),
  ): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO storage_trash_batches(id,created_at,remaining_ms,last_seen_at,status,reason,updated_at,policy_version) VALUES (?,?,?,NULL,'pending',NULL,?,?)",
        )
        .run(batchId, iso, remainingMs, iso, policyVersion);
      const insert = this.db.prepare(
        "INSERT INTO storage_trash_batch_items(batch_id,recording_id,position,room_id,room_name,title,started_at,primary_path,primary_created_at,hit_scope,size_bytes,files) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      );
      for (const item of items) {
        insert.run(
          batchId,
          item.recordingId,
          item.position,
          item.roomId,
          item.roomName,
          item.title,
          item.startedAt,
          item.primaryPath,
          item.primaryCreatedAt,
          item.hitScope,
          item.sizeBytes,
          item.files,
        );
      }
    })();
  }

  setBatchStatus(
    batchId: string,
    expectedStatus: string,
    status: string,
    reason: string | null,
    iso: string,
  ): boolean {
    const result = this.db
      .prepare(
        "UPDATE storage_trash_batches SET status=?, reason=?, updated_at=? WHERE id=? AND status=?",
      )
      .run(status, reason, iso, batchId, expectedStatus);
    return result.changes > 0;
  }

  updateBatchCountdown(
    batchId: string,
    remainingMs: number,
    lastSeenAt: number | null,
    iso: string,
  ): void {
    this.db
      .prepare(
        "UPDATE storage_trash_batches SET remaining_ms=?, last_seen_at=?, updated_at=? WHERE id=? AND status='pending'",
      )
      .run(remainingMs, lastSeenAt, iso, batchId);
  }

  pauseBatchCountdown(batchId: string, iso: string): void {
    this.db
      .prepare(
        "UPDATE storage_trash_batches SET last_seen_at=NULL, updated_at=? WHERE id=? AND status='pending'",
      )
      .run(iso, batchId);
  }

  deleteBatchItem(batchId: string, recordingId: string): void {
    this.db
      .prepare(
        "DELETE FROM storage_trash_batch_items WHERE batch_id=? AND recording_id=?",
      )
      .run(batchId, recordingId);
  }

  countBatchItems(batchId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS c FROM storage_trash_batch_items WHERE batch_id=?",
      )
      .get(batchId) as { c: number };
    return row.c;
  }

  insertResult(input: ResultInput, iso: string): void {
    this.db
      .prepare(
        "INSERT INTO storage_cleanup_results(id,batch_id,recording_id,room_id,status,moved_files,total_files,moved_bytes,reason,recording_title,room_name,file_names,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        randomUUID(),
        input.batchId,
        input.recordingId,
        input.roomId,
        input.status,
        input.movedFiles,
        input.totalFiles,
        input.movedBytes,
        input.reason,
        input.recordingTitle,
        input.roomName,
        JSON.stringify(input.fileNames),
        iso,
      );
    this.db
      .prepare(
        "DELETE FROM storage_cleanup_results WHERE id IN (SELECT id FROM storage_cleanup_results ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?)",
      )
      .run(MAX_RECENT_RESULTS);
  }

  insertTrashOp(
    id: string,
    batchId: string,
    recordingId: string,
    filePath: string,
    fingerprint: string,
    sizeBytes: number,
    iso: string,
  ): void {
    this.db
      .prepare(
        "INSERT INTO storage_trash_ops(id,batch_id,recording_id,path,fingerprint,size_bytes,status,error,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        batchId,
        recordingId,
        filePath,
        fingerprint,
        sizeBytes,
        "pending",
        null,
        iso,
        iso,
      );
  }

  updateTrashOp(id: string, status: string, error: string | null, iso: string): void {
    this.db
      .prepare(
        "UPDATE storage_trash_ops SET status=?, error=?, updated_at=? WHERE id=?",
      )
      .run(status, error, iso, id);
  }

  pendingOpsForBatch(batchId: string): PendingTrashOp[] {
    return this.db
      .prepare(
        "SELECT * FROM storage_trash_ops WHERE batch_id=? AND status='pending'",
      )
      .all(batchId) as PendingTrashOp[];
  }

  transaction(work: () => void): void {
    this.db.transaction(work)();
  }
}
